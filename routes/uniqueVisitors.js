/**
 * Cloudflare Unique Visitors Route & Controller for Multi-Website Setup
 * 
 * Each website sends its own Cloudflare configuration (ZONE_ID, ACCOUNT_ID,
 * API_TOKEN, BASE_SEED) from its own config.js / frontend requests.
 * 
 * Features:
 * - Multi-website dynamic resolution from query params, body, headers, or website folder config.js
 * - Isolated per-website caching (keyed by Zone ID or Website Name) so sites never overwrite each other
 * - Cloudflare GraphQL Analytics API with fallback to REST Analytics Dashboard
 * - 8-second AbortController timeout & graceful fallback (never crashes backend)
 * 
 * Supported endpoints:
 * - GET /api/unique-visitors
 * - GET /backend/unique-visitors
 * - GET /unique-visitors
 * - POST /api/unique-visitors
 */

const fs = require('fs');
const path = require('path');

// Per-website / Per-zone cache map: cacheKey -> { data, timestamp }
const siteCaches = new Map();
const CACHE_TTL = parseInt(process.env.VISITOR_CACHE_TTL_MS || '600000', 10) || 10 * 60 * 1000; // 10 minutes

/**
 * Safely parse CLOUDFLARE_CONFIG from a website's config.js file on disk
 */
function parseConfigJs(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf8');
    const result = {};

    const accMatch = content.match(/ACCOUNT_ID\s*:\s*['"`]([^'"`]*)['"`]/i);
    if (accMatch) result.ACCOUNT_ID = accMatch[1].trim();

    const zoneMatch = content.match(/ZONE_ID\s*:\s*['"`]([^'"`]*)['"`]/i);
    if (zoneMatch) result.ZONE_ID = zoneMatch[1].trim();

    const tokenMatch = content.match(/API_TOKEN\s*:\s*['"`]([^'"`]*)['"`]/i);
    if (tokenMatch) result.API_TOKEN = tokenMatch[1].trim();

    const seedMatch = content.match(/BASE_SEED\s*:\s*(\d+)/i);
    if (seedMatch) result.BASE_SEED = parseInt(seedMatch[1], 10);

    const siteMatch = content.match(/SITE_NAME\s*:\s*['"`]([^'"`]*)['"`]/i);
    if (siteMatch) result.SITE_NAME = siteMatch[1].trim();

    return result;
  } catch (_) {
    return null;
  }
}

/**
 * Resolve Cloudflare settings dynamically per website:
 * Priority:
 * 1. Request Query Params / POST Body / Headers (sent by frontend config.js)
 * 2. Website folder config.js on disk (e.g. Dropbox/<website>/config.js)
 * 3. Environment variables (global fallback)
 */
function resolveWebsiteConfig(req) {
  const query = req.query || {};
  const body = req.body || {};
  const headers = req.headers || {};

  // Extract from incoming HTTP request
  let zoneId = query.zone_id || query.zoneId || body.zone_id || body.zoneId || headers['x-cf-zone-id'] || '';
  let accountId = query.account_id || query.accountId || body.account_id || body.accountId || headers['x-cf-account-id'] || '';
  let apiToken = query.api_token || query.apiToken || body.api_token || body.apiToken || headers['x-cf-api-token'] || '';
  let baseSeed = query.base_seed !== undefined ? parseInt(query.base_seed, 10) :
                (body.base_seed !== undefined ? parseInt(body.base_seed, 10) :
                (headers['x-base-seed'] !== undefined ? parseInt(headers['x-base-seed'], 10) : undefined));

  let site = (query.site || query.website || body.site || body.website || headers['x-website'] || '').trim();

  // If website site name or folder is identified, check its local config.js
  const candidatePaths = [];

  if (site) {
    candidatePaths.push(path.join('C:', 'Users', 'herry', 'Dropbox', site, 'config.js'));
    candidatePaths.push(path.resolve(__dirname, '..', '..', site, 'config.js'));
    candidatePaths.push(path.resolve(__dirname, '..', site, 'config.js'));
  }

  // Detect from Referer / Origin header (e.g. portakabin.in -> pk, hibiz.in -> webHiBiz)
  const referer = headers.referer || headers.origin || '';
  if (referer) {
    try {
      const host = new URL(referer).hostname;
      if (!site) site = host;
    } catch (_) {}

    if (/portakabin|\bpk\b/i.test(referer)) {
      candidatePaths.push(path.join('C:', 'Users', 'herry', 'Dropbox', 'pk', 'config.js'));
      if (!site) site = 'pk';
    }
    if (/hibiz/i.test(referer)) {
      candidatePaths.push(path.join('C:', 'Users', 'herry', 'Dropbox', 'webHiBiz', 'config.js'));
      if (!site) site = 'webHiBiz';
    }
  }

  // General known Dropbox website locations
  candidatePaths.push(path.join('C:', 'Users', 'herry', 'Dropbox', 'pk', 'config.js'));
  candidatePaths.push(path.join('C:', 'Users', 'herry', 'Dropbox', 'webHiBiz', 'config.js'));

  for (const cfgPath of candidatePaths) {
    if (cfgPath && fs.existsSync(cfgPath)) {
      const parsed = parseConfigJs(cfgPath);
      if (parsed) {
        if (!zoneId && parsed.ZONE_ID) zoneId = parsed.ZONE_ID;
        if (!accountId && parsed.ACCOUNT_ID) accountId = parsed.ACCOUNT_ID;
        if (!apiToken && parsed.API_TOKEN) apiToken = parsed.API_TOKEN;
        if (baseSeed === undefined && parsed.BASE_SEED !== undefined) baseSeed = parsed.BASE_SEED;
        if (!site && parsed.SITE_NAME) site = parsed.SITE_NAME;
        if (zoneId && apiToken) break;
      }
    }
  }

  // Global fallback from environment
  if (!zoneId) zoneId = process.env.CF_ZONE_ID || process.env.ZONE_ID || '';
  if (!accountId) accountId = process.env.CF_ACCOUNT_ID || process.env.ACCOUNT_ID || '';
  if (!apiToken) apiToken = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || '';
  if (baseSeed === undefined || isNaN(baseSeed)) {
    baseSeed = parseInt(process.env.VISITOR_BASE_SEED || '0', 10) || 0;
  }

  return {
    zoneId: String(zoneId).trim(),
    accountId: String(accountId).trim(),
    apiToken: String(apiToken).trim(),
    baseSeed: Number(baseSeed) || 0,
    site: site || 'default'
  };
}

/**
 * Fetch unique visitors from Cloudflare API with 8s timeout
 */
async function fetchFromCloudflare(zoneId, accountId, apiToken) {
  if (!zoneId || !apiToken) {
    return 0;
  }

  let uniqueCount = 0;

  // 1. Cloudflare GraphQL Analytics API
  try {
    const graphqlQuery = {
      query: `
        query GetZoneUniques($zoneTag: String!, $since: Date!) {
          viewer {
            zones(filter: { zoneTag: $zoneTag }) {
              httpRequests1dGroups(
                limit: 1000,
                filter: { date_geq: $since }
              ) {
                uniq {
                  uniques
                }
              }
            }
          }
        }
      `,
      variables: {
        zoneTag: zoneId,
        since: "2024-01-01"
      }
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const gqlRes = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiToken}`
      },
      body: JSON.stringify(graphqlQuery),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (gqlRes.ok) {
      const gqlData = await gqlRes.json();
      const zones = gqlData?.data?.viewer?.zones;
      if (zones && zones.length > 0 && Array.isArray(zones[0].httpRequests1dGroups)) {
        uniqueCount = zones[0].httpRequests1dGroups.reduce((acc, row) => {
          return acc + (row.uniq?.uniques || 0);
        }, 0);
      }
    } else {
      console.warn(`[Cloudflare API Warning] Zone ${zoneId} GraphQL status ${gqlRes.status}`);
    }
  } catch (gqlErr) {
    console.warn(`[Cloudflare GraphQL Warning: ${zoneId}]`, gqlErr.message);
  }

  // 2. Fallback to Cloudflare REST Analytics Dashboard API
  if (uniqueCount === 0) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const restRes = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/analytics/dashboard?since=-43200`,
        {
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
          },
          signal: controller.signal
        }
      );

      clearTimeout(timeoutId);

      if (restRes.ok) {
        const restData = await restRes.json();
        uniqueCount = restData?.result?.totals?.uniques?.value || 0;
      }
    } catch (restErr) {
      console.warn(`[Cloudflare REST Warning: ${zoneId}]`, restErr.message);
    }
  }

  return uniqueCount;
}

/**
 * Controller handler for Unique Visitors
 */
async function getUniqueVisitorsHandler(req, res) {
  // CORS Headers
  if (res.setHeader) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-cf-zone-id, x-cf-api-token, x-cf-account-id, x-base-seed, x-website');
    res.setHeader('Content-Type', 'application/json');
  }

  if (req.method === 'OPTIONS') {
    return res.status ? res.status(204).end() : (res.statusCode = 204, res.end());
  }

  // Handle optional POST sync ping
  if (req.method === 'POST' && req.body && req.body.action === 'log_visitor') {
    const payload = { success: true, message: 'Visitor activity acknowledged', timestamp: new Date().toISOString() };
    return res.status ? res.status(200).json(payload) : res.end(JSON.stringify(payload));
  }

  // Resolve config specific to this calling website
  const siteConfig = resolveWebsiteConfig(req);
  const { zoneId, accountId, apiToken, baseSeed, site } = siteConfig;

  // Check refresh flag
  const query = req.query || {};
  const forceRefresh = query.refresh === 'true' || query.refresh === '1';

  // Distinct cache key per website / zone
  const cacheKey = zoneId || site || 'default';
  const now = Date.now();
  const cachedEntry = siteCaches.get(cacheKey);

  // Return isolated website cached data if valid
  if (!forceRefresh && cachedEntry && (now - cachedEntry.timestamp < CACHE_TTL)) {
    const cachedPayload = Object.assign({}, cachedEntry.data, { cached: true });
    return res.status ? res.status(200).json(cachedPayload) : res.end(JSON.stringify(cachedPayload));
  }

  try {
    const uniques = await fetchFromCloudflare(zoneId, accountId, apiToken);
    const totalCount = baseSeed + uniques;

    const payload = {
      success: true,
      site: site,
      unique_visitors: totalCount,
      cloudflare_uniques: uniques,
      base_seed: baseSeed,
      zone_id: zoneId || null,
      account_id: accountId || null,
      cached: false,
      timestamp: new Date().toISOString()
    };

    if (!zoneId || !apiToken) {
      payload.notice = `Cloudflare credentials for site '${site}' not fully set; returning base seed count.`;
    }

    // Save in isolated per-site cache
    siteCaches.set(cacheKey, {
      data: payload,
      timestamp: now
    });

    return res.status ? res.status(200).json(payload) : res.end(JSON.stringify(payload));
  } catch (error) {
    console.error(`⚠️ [Unique Visitors API Error for ${site}]`, error.message);

    if (cachedEntry) {
      const stalePayload = Object.assign({}, cachedEntry.data, {
        cached: true,
        stale: true,
        warning: error.message
      });
      return res.status ? res.status(200).json(stalePayload) : res.end(JSON.stringify(stalePayload));
    }

    const fallbackPayload = {
      success: true,
      site: site,
      unique_visitors: baseSeed,
      cloudflare_uniques: 0,
      base_seed: baseSeed,
      zone_id: zoneId || null,
      account_id: accountId || null,
      cached: false,
      warning: error.message,
      timestamp: new Date().toISOString()
    };

    return res.status ? res.status(200).json(fallbackPayload) : res.end(JSON.stringify(fallbackPayload));
  }
}

// Express Router definition
const express = require('express');
const router = express.Router();

router.all('/', getUniqueVisitorsHandler);
router.all('/unique-visitors', getUniqueVisitorsHandler);

module.exports = {
  router,
  handler: getUniqueVisitorsHandler,
  resolveWebsiteConfig,
  fetchFromCloudflare
};
