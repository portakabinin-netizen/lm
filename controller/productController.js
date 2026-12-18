const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const https = require('https');

// Built-in HSN/SAC (minimum 6/8-digit) -> GST Rate reference
const CURATED_HSN_GST = [
  { hsn: '94069010', gst_rate: 18, description: 'Prefabricated buildings / Portable cabins / Site offices', keywords: ['prefab', 'portakabin', 'cabin', 'house', 'office', 'guard', 'building', 'toilet', 'container'] },
  { hsn: '73089090', gst_rate: 18, description: 'Structures & parts of iron/steel; PUF/sandwich panels & MS trusses', keywords: ['puf', 'pir', 'panel', 'roof', 'wall', 'sandwich', 'structure', 'truss', 'steel', 'camlock', 'shed', 'peb', 'ms pipe'] },
  { hsn: '39211390', gst_rate: 18, description: 'Cellular polyurethane (PUF/PIR) foam insulation sheets & boards', keywords: ['puf', 'pir', 'polyurethane', 'foam', 'insulation'] },
  { hsn: '39211100', gst_rate: 18, description: 'Cellular polystyrene (EPS / Thermocol) insulation sheets', keywords: ['eps', 'thermocol', 'polystyrene', 'sheet', 'core'] },
  { hsn: '39209999', gst_rate: 18, description: 'PVC sheets, strips & non-cellular plastic panels', keywords: ['pvc', 'plastic', 'acrylic', 'polycarbonate'] },
  { hsn: '39259090', gst_rate: 18, description: 'Builders ware of plastics (FRP/PVC cabins, doors, windows, sanitary tanks)', keywords: ['frp', 'fiberglass', 'door', 'window'] },
  { hsn: '72107000', gst_rate: 18, description: 'Flat-rolled steel clad/plated/coated & painted (PPGI / PPGL / GI coils)', keywords: ['coil', 'ppgi', 'ppgl', 'galvanized', 'jsw', 'tata', 'apollo', 'amns', 'sail', 'gl sheet'] },
  { hsn: '72169990', gst_rate: 18, description: 'Angles, shapes & sections of iron or non-alloy steel', keywords: ['angle', 'channel', 'beam', 'purlin'] },
  { hsn: '73066100', gst_rate: 18, description: 'Tubes, pipes & hollow profiles of iron/steel (MS square/rectangular tubes)', keywords: ['pipe', 'tube', 'hollow'] },
  { hsn: '73181400', gst_rate: 18, description: 'Self-tapping screws, bolts, nuts, rivets & fasteners', keywords: ['screw', 'bolt', 'nut', 'fastener', 'hardware', 'rivet'] },
  { hsn: '76101000', gst_rate: 18, description: 'Aluminium structures, doors, windows, frames & extrusion profiles', keywords: ['aluminium', 'aluminum', 'sliding', 'glazing'] },
  { hsn: '68061000', gst_rate: 18, description: 'Slag wool, rock wool & mineral wools (acoustic/thermal insulation)', keywords: ['rockwool', 'rock wool', 'glasswool', 'mineral wool', 'acoustic'] },
  { hsn: '68118200', gst_rate: 18, description: 'Cellulose fibre-cement sheets, boards & Aerocon wall panels', keywords: ['fibre cement', 'fiber cement', 'bison', 'aerocon', 'cement board'] },
  { hsn: '25232910', gst_rate: 28, description: 'Portland cement, ordinary grey & hydraulic cements', keywords: ['cement'] },
  { hsn: '84158210', gst_rate: 28, description: 'Split / packaged air conditioning machines & HVAC clean room chillers', keywords: ['ac', 'hvac', 'air condition', 'chiller', 'cooling'] },
  { hsn: '85369090', gst_rate: 18, description: 'Electrical switches, sockets, MCB distribution boxes & relays', keywords: ['electrical', 'switch', 'socket', 'mcb', 'panel board'] },
  { hsn: '85444999', gst_rate: 18, description: 'Insulated wires, cables & electrical conductors', keywords: ['wire', 'cable', 'wiring'] },
  { hsn: '32089090', gst_rate: 18, description: 'Paints, enamels, primers & industrial epoxy coatings', keywords: ['paint', 'primer', 'epoxy', 'coating'] },
  { hsn: '44123990', gst_rate: 18, description: 'Plywood, veneered panels & laminated wood / wooden flooring', keywords: ['plywood', 'ply', 'wood', 'pinewood', 'floor'] },
  { hsn: '995411', gst_rate: 18, description: 'SAC: Construction, erection, fabrication & installation services', keywords: ['install', 'erection', 'fabrication', 'service', 'labour', 'contract'] },
  { hsn: '997319', gst_rate: 18, description: 'SAC: Leasing / rental services without operator', keywords: ['rental', 'lease', 'hire'] },
];

let cachedOnlineHsnList = null;
let cachedOnlineHsnAt = 0;

function fetchJsonUrl(url, timeoutMs = 3500) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'HiBiz-ERP/1.0' } }, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        return fetchJsonUrl(resp.headers.location, timeoutMs).then(resolve).catch(reject);
      }
      if (resp.statusCode !== 200) {
        resp.resume();
        return reject(new Error(`HTTP ${resp.statusCode}`));
      }
      let raw = '';
      resp.on('data', (c) => { raw += c; });
      resp.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('Timeout')); });
    req.on('error', reject);
  });
}

async function getOnlineHsnDataset() {
  const ttlMs = 1000 * 60 * 60 * 12; // 12h cache
  if (cachedOnlineHsnList && (Date.now() - cachedOnlineHsnAt) < ttlMs) {
    return { list: cachedOnlineHsnList, source: 'internet-cache' };
  }
  const urls = [
    'https://cdn.jsdelivr.net/gh/crusher95/hsn-sac-gst-json@master/hsn_all.json',
    'https://raw.githubusercontent.com/crusher95/hsn-sac-gst-json/master/hsn_all.json',
  ];
  for (const u of urls) {
    try {
      const data = await fetchJsonUrl(u, 3800);
      const arr = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : []);
      if (arr.length) {
        cachedOnlineHsnList = arr.map((x) => ({
          hsn: String(x.hsn || x.code || x.HSN || x.sac || '').trim(),
          gst_rate: x.gst_rate != null ? Number(x.gst_rate) : (x.rate != null ? Number(x.rate) : null),
          description: String(x.description || x.desc || x.name || '').trim(),
        })).filter((x) => x.hsn);
        cachedOnlineHsnAt = Date.now();
        return { list: cachedOnlineHsnList, source: u };
      }
    } catch (_) {}
  }
  return { list: [], source: 'offline' };
}

function parseGstRateVal(val, fallback = 18) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  return isNaN(num) || num < 0 || num > 100 ? fallback : num;
}

function inferGstForHsn(hsn, fallback = 18) {
  const clean = String(hsn || '').replace(/\s+/g, '');
  if (!clean) return fallback;
  const hit = CURATED_HSN_GST.find((x) => clean.startsWith(x.hsn) || x.hsn.startsWith(clean));
  return hit ? hit.gst_rate : fallback;
}

exports.lookupHsnGst = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const hsnQ = String(req.query.hsn || '').trim().replace(/\s+/g, '');
    const results = [];
    const seen = new Set();

    // 1. Check curated exact/keyword matches first (always >= 6 digits)
    CURATED_HSN_GST.forEach((item) => {
      if (item.hsn.replace(/\D/g, '').length < 6) return;
      const matchHsn = hsnQ && (item.hsn.startsWith(hsnQ) || hsnQ.startsWith(item.hsn));
      const matchQ = q && (
        item.hsn.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.keywords.some((kw) => q.includes(kw) || kw.includes(q))
      );
      if (matchHsn || matchQ || (!q && !hsnQ)) {
        if (!seen.has(item.hsn)) {
          seen.add(item.hsn);
          results.push({ hsn: item.hsn, gst_rate: item.gst_rate, description: item.description, origin: 'standard' });
        }
      }
    });

    // 2. If internet is connected, also search online HSN/GST JSON dataset (strictly >= 6 digits)
    let onlineSource = 'offline';
    const online = await getOnlineHsnDataset();
    if (online.list.length) {
      onlineSource = online.source;
      for (const item of online.list) {
        if (results.length >= 15) break;
        const cleanDigits = String(item.hsn || '').replace(/\D/g, '');
        if (cleanDigits.length < 6) continue;
        if (seen.has(item.hsn)) continue;
        const matchHsn = hsnQ && item.hsn.startsWith(hsnQ);
        const matchQ = q && (item.hsn.toLowerCase().includes(q) || item.description.toLowerCase().includes(q));
        if (matchHsn || matchQ) {
          seen.add(item.hsn);
          results.push({
            hsn: item.hsn,
            gst_rate: item.gst_rate != null ? item.gst_rate : inferGstForHsn(item.hsn, 18),
            description: item.description || `HSN ${item.hsn}`,
            origin: 'internet',
          });
        }
      }
    }

    res.json({
      success: true,
      online: onlineSource !== 'offline',
      source: onlineSource,
      results: results.slice(0, 15),
    });
  } catch (err) {
    res.json({ success: true, online: false, source: 'fallback', results: [] });
  }
};

// Helper to ensure valid tenant models
const getModels = (req) => {
  if (!req.tenantModels) throw new Error('Tenant database not initialized for this request.');
  return req.tenantModels;
};

function computeCRateFromMargin(vRate, marginPct) {
  const vr = Number(vRate);
  const mg = Number(marginPct);
  if (!isFinite(vr) || vr <= 0 || !isFinite(mg)) return 0;
  return Math.round(vr * (1 + mg / 100) * 100) / 100;
}

function resolvePufPanelHierarchy(rawCatName, rawItemName, meta = {}) {
  const catStr = String(rawCatName || '').trim();
  const itemStr = String(rawItemName || '').trim();
  const supStr = String(meta.supplyType || '').trim();
  const combo = `${catStr} ${supStr} ${meta.panelType || ''} ${meta.variant || ''} ${itemStr}`.toLowerCase();

  let panelProduct = '';
  if (/crest[_\s-]*30/.test(combo)) panelProduct = 'Roof Crest 30';
  else if (/crest[_\s-]*35/.test(combo)) panelProduct = 'Roof Crest 35';
  else if (/without[_\s-]*camlock/.test(combo)) panelProduct = 'Wall Without Camlock';
  else if (/with[_\s-]*camlock/.test(combo) || (catStr.toLowerCase().includes('wall') && catStr.toLowerCase().includes('camlock'))) {
    panelProduct = 'Wall With Camlock';
  }

  const isLegacyPanelCat = /^(roof|wall)\s*[–\-]\s*(crest\s*30|crest\s*35|with\s*camlock|without\s*camlock)$/i.test(catStr);
  if (panelProduct) {
    let spec = itemStr;
    // Strip leading product label if already prefixed (e.g. "Roof Crest 30 | JSW | 0.35/0.35 | 30mm")
    spec = spec.replace(/^(Roof\s*[–\-]?\s*Crest\s*(?:30|35)|Wall\s*[–\-]?\s*With(?:out)?\s*Camlock)\s*\|\s*/i, '').trim();
    if (!spec && meta.brand && meta.coilThickness && meta.coreThickness) {
      spec = `${meta.brand} | ${meta.coilThickness} | ${meta.coreThickness}mm`;
    }
    return {
      category: (isLegacyPanelCat || !catStr || /puf/i.test(catStr)) ? 'PUF Insulated Panels' : catStr,
      product: panelProduct,
      spec: spec || itemStr,
      isLegacyPanelCat,
    };
  }
  return null;
}

function normCatalogKey(val) {
  return String(val || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

async function findCategoryByNormalizedName(Categories, rawName) {
  const targetKey = normCatalogKey(rawName);
  if (!targetKey) return null;
  const all = await Categories.find({});
  return all.find((c) => normCatalogKey(c.categoryName || c.name) === targetKey) || null;
}

/* ── CATEGORIES ───────────────────────────────────────────────────────────── */
exports.getCategories = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const categories = await Categories.find().sort({ createdAt: -1 }).lean();
    // Return array directly, with fallback support for object readers
    res.json(categories);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getCategoryById = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const cat = await Categories.findById(req.params.categoryId).lean();
    if (!cat) return res.status(404).json({ message: 'Category not found' });
    res.json(cat);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.addCategory = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const categoryName = (req.body.categoryName || req.body.name || '').trim().replace(/\s+/g, ' ');
    const hsn_sac = (req.body.hsn_sac || '').trim();
    const rawTax = req.body.tax_rate ?? req.body.gst_rate ?? req.body.gstRate;
    const tax_rate = parseGstRateVal(rawTax, inferGstForHsn(hsn_sac, 18));
    const marginVal = req.body.margin !== undefined && req.body.margin !== '' ? Number(req.body.margin) : 15;

    if (!categoryName) return res.status(400).json({ error: 'Category name is required' });

    const dup = await findCategoryByNormalizedName(Categories, categoryName);
    if (dup) {
      return res.status(409).json({ error: `Category "${dup.categoryName || categoryName}" already exists.` });
    }

    const newCat = new Categories({
      categoryName,
      name: categoryName,
      hsn_sac,
      tax_rate,
      margin: isFinite(marginVal) ? marginVal : 15,
      products: [],
    });
    await newCat.save();
    res.status(201).json(newCat);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.updateCategory = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const category = await Categories.findById(req.params.categoryId);
    if (!category) return res.status(404).json({ error: 'Category not found' });

    const { categoryName, name, hsn_sac, description, margin, cascadeToProducts } = req.body;
    const rawTax = req.body.tax_rate ?? req.body.gst_rate ?? req.body.gstRate;

    const nextNameRaw = categoryName !== undefined ? categoryName : name;
    if (nextNameRaw !== undefined) {
      const cleanName = String(nextNameRaw).trim().replace(/\s+/g, ' ');
      if (!cleanName) return res.status(400).json({ error: 'Category name cannot be empty' });
      const existing = await findCategoryByNormalizedName(Categories, cleanName);
      if (existing && String(existing._id) !== String(category._id)) {
        return res.status(409).json({ error: `Category "${existing.categoryName}" already exists.` });
      }
      category.categoryName = cleanName;
      category.name = cleanName;
    }
    if (hsn_sac !== undefined) category.hsn_sac = hsn_sac.trim();
    if (rawTax !== undefined && rawTax !== '') category.tax_rate = parseGstRateVal(rawTax, 18);
    if (margin !== undefined && margin !== '' && isFinite(Number(margin))) category.margin = Number(margin);
    if (description !== undefined) category.description = description.trim();

    if (cascadeToProducts && Array.isArray(category.products)) {
      category.products.forEach((p) => {
        if (category.hsn_sac) p.hsn_sac = category.hsn_sac;
        if (category.tax_rate != null) p.tax_rate = category.tax_rate;
      });
    }

    await category.save();
    res.json(category);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.deleteCategory = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const category = await Categories.findById(req.params.categoryId);
    if (!category) return res.status(404).json({ error: 'Category not found' });
    if (category.products && category.products.length > 0) {
      return res.status(400).json({ error: 'Category contains products. Remove products first.' });
    }

    await Categories.findByIdAndDelete(req.params.categoryId);
    res.json({ success: true, message: 'Category deleted' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

/* ── PRODUCTS ─────────────────────────────────────────────────────────────── */
exports.addProduct = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const { categoryId, productName, name, brand, itemCode, description, hsn_sac, UoM, unit, margin, price, buyPrice, salePrice, tax_rate } = req.body;

    const pName = (productName || name || '').trim().replace(/\s+/g, ' ');
    const bName = String(brand || '').trim().replace(/\s+/g, ' ');
    if (!categoryId || !pName) {
      return res.status(400).json({ error: 'Category and Product Name are required' });
    }

    const category = await Categories.findById(categoryId);
    if (!category) return res.status(404).json({ error: 'Category not found' });

    const pKey = normCatalogKey(pName);
    const bKey = normCatalogKey(bName);
    const prodDup = (category.products || []).find(
      (p) => normCatalogKey(p.productName) === pKey && normCatalogKey(p.brand) === bKey
    );
    if (prodDup) {
      const lbl = bName ? `${prodDup.productName} (${bName})` : prodDup.productName;
      return res.status(409).json({
        error: `Product "${lbl}" already exists in category "${category.categoryName}".`,
      });
    }

    const buyVal = buyPrice !== undefined && buyPrice !== '' ? parseFloat(buyPrice) || 0 : 0;
    const marginVal = margin !== undefined && margin !== '' ? Number(margin) : (category.margin != null ? Number(category.margin) : 15);
    let saleVal = salePrice !== undefined && salePrice !== '' ? parseFloat(salePrice) || 0 : (parseFloat(price) || 0);
    if (buyVal > 0 && saleVal <= 0) {
      saleVal = computeCRateFromMargin(buyVal, marginVal);
    }
    const stdPrice = parseFloat(price) > 0 ? parseFloat(price) : saleVal;

    const newProd = {
      productName: pName,
      brand: bName,
      itemCode: String(itemCode || '').trim(),
      description: (description || pName).trim(),
      hsn_sac: (hsn_sac || category.hsn_sac || '').trim(),
      UoM: (UoM || unit || 'PCS').trim(),
      margin: marginVal,
      price: stdPrice,
      buyPrice: buyVal,
      salePrice: saleVal,
      tax_rate: parseGstRateVal(tax_rate, category.tax_rate ?? inferGstForHsn(hsn_sac || category.hsn_sac, 18)),
      active: true,
    };

    category.products.push(newProd);
    await category.save();

    const added = category.products[category.products.length - 1];
    res.status(201).json(added);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.updateProduct = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const { categoryId, productId } = req.params;

    const category = await Categories.findById(categoryId);
    if (!category) return res.status(404).json({ error: 'Category not found' });

    const product = category.products.id(productId);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const { productName, name, brand, itemCode, description, hsn_sac, UoM, unit, margin, price, buyPrice, salePrice, tax_rate, active } = req.body;
    const nextProdName = productName !== undefined ? productName : name;
    const targetName = nextProdName !== undefined ? String(nextProdName).trim().replace(/\s+/g, ' ') : product.productName;
    const targetBrand = brand !== undefined ? String(brand).trim().replace(/\s+/g, ' ') : (product.brand || '');

    if (!targetName) return res.status(400).json({ error: 'Product name cannot be empty' });
    const pKey = normCatalogKey(targetName);
    const bKey = normCatalogKey(targetBrand);
    const dupProd = (category.products || []).find(
      (p) => String(p._id) !== String(productId) && normCatalogKey(p.productName) === pKey && normCatalogKey(p.brand) === bKey
    );
    if (dupProd) {
      const lbl = targetBrand ? `${dupProd.productName} (${targetBrand})` : dupProd.productName;
      return res.status(409).json({ error: `Product "${lbl}" already exists in this category.` });
    }

    product.productName = targetName;
    if (brand !== undefined) product.brand = targetBrand;
    if (itemCode !== undefined) product.itemCode = String(itemCode).trim();
    if (description !== undefined) product.description = description.trim();
    if (hsn_sac !== undefined) product.hsn_sac = hsn_sac.trim();
    if (UoM !== undefined) product.UoM = UoM.trim();
    if (unit !== undefined && !UoM) product.UoM = unit.trim();
    if (margin !== undefined && margin !== '') product.margin = Number(margin);
    if (buyPrice !== undefined && buyPrice !== '') product.buyPrice = parseFloat(buyPrice) || 0;
    if (salePrice !== undefined && salePrice !== '') {
      product.salePrice = parseFloat(salePrice) || 0;
      if (price === undefined && product.salePrice > 0) product.price = product.salePrice;
    } else if (product.buyPrice > 0 && (margin !== undefined || buyPrice !== undefined)) {
      const calcSale = computeCRateFromMargin(product.buyPrice, product.margin ?? category.margin ?? 15);
      if (calcSale > 0) {
        product.salePrice = calcSale;
        product.price = calcSale;
      }
    }
    if (price !== undefined && price !== '') product.price = parseFloat(price) || 0;
    if (tax_rate !== undefined && tax_rate !== '') product.tax_rate = parseGstRateVal(tax_rate, 18);
    if (active !== undefined) product.active = active;

    await category.save();

    if (margin !== undefined && margin !== '' && isFinite(Number(margin))) {
      try {
        const { VendorRates } = getModels(req);
        const linkedRates = await VendorRates.find({ categoryId: category._id, productId: product._id });
        for (const vr of linkedRates) {
          const vRateVal = Number(vr.buyPrice > 0 ? vr.buyPrice : (vr.price || 0));
          vr.margin = Number(margin);
          if (vRateVal > 0) vr.salePrice = computeCRateFromMargin(vRateVal, vr.margin);
          await vr.save();
        }
      } catch (_) {}
    }

    res.json({ success: true, message: 'Product updated', data: product });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    const { Categories } = getModels(req);
    const { categoryId, productId } = req.params;

    const category = await Categories.findById(categoryId);
    if (!category) return res.status(404).json({ error: 'Category not found' });

    const product = category.products.id(productId);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    product.deleteOne();
    await category.save();

    res.json({ success: true, message: 'Product deleted' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

/* ── VENDOR RATES ─────────────────────────────────────────────────────────── */
exports.getVendorRatesByCategory = async (req, res) => {
  try {
    const { VendorRates } = getModels(req);
    const { vendorId, categoryId } = req.params;

    const rates = await VendorRates.find({ vendorId, categoryId }).lean();
    const reqRole = String(req.user?.userRole || '').toLowerCase();
    const isVendorUser = ['vendor', 'supplier', 'contractor', 'partner'].some((k) => reqRole.includes(k));
    const products = rates.map((r) => {
      const bPrice = Number(r.buyPrice !== undefined && r.buyPrice !== null ? r.buyPrice : (r.price || 0));
      const sPrice = Number(r.salePrice !== undefined && r.salePrice !== null ? r.salePrice : 0);
      const effMargin = r.margin != null ? Number(r.margin) : 15;
      const obj = {
        productId: r.productId,
        price: bPrice,
        buyPrice: bPrice,
        UoM: r.UoM || 'PCS',
      };
      if (!isVendorUser) {
        obj.margin = effMargin;
        obj.salePrice = sPrice > 0 ? sPrice : (bPrice > 0 ? computeCRateFromMargin(bPrice, effMargin) : 0);
      }
      return obj;
    });

    res.json({
      vendorId,
      categoryId,
      products,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.addVendorRates = async (req, res) => {
  try {
    const { VendorRates, Categories } = getModels(req);
    const payload = req.body;
    if (!Array.isArray(payload)) {
      return res.status(400).json({ error: 'Payload must be an array of rate items' });
    }
    const reqRole = String(req.user?.userRole || '').toLowerCase();
    const isVendorUser = ['vendor', 'supplier', 'contractor', 'partner'].some((k) => reqRole.includes(k));

    for (const item of payload) {
      const {
        price,
        buyPrice,
        salePrice,
        margin,
        UoM,
        productName,
        description,
        categoryName,
        brand,
        size,
        itemCode,
        hsn_sac,
        supplyType,
        panelType,
        variant,
        coilThickness,
        coreThickness,
      } = item;

      const vendorId = isVendorUser && req.user?.userId ? String(req.user.userId) : item.vendorId;
      let categoryId = item.categoryId;
      let productId = item.productId;
      if (!vendorId || (!categoryId && !categoryName) || !productName) continue;

      const numBuy = buyPrice !== undefined && buyPrice !== null && buyPrice !== ''
        ? Number(buyPrice)
        : (price !== undefined && price !== null && price !== '' ? Number(price) : 0);
      const hasSaleInput = !isVendorUser && salePrice !== undefined && salePrice !== null && salePrice !== '';
      const numSale = hasSaleInput ? Number(salePrice) : undefined;

      // Resolve or auto-create Category if categoryId is absent / 'NEW'
      let catDoc = null;
      if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
        try { catDoc = await Categories.findById(categoryId); } catch (_) {}
      }
      if (!catDoc && categoryName) {
        const cleanCatName = String(categoryName).trim().replace(/\s+/g, ' ');
        const allCats = await Categories.find({});
        catDoc = allCats.find(c => normCatalogKey(c.categoryName || c.name) === normCatalogKey(cleanCatName)) || null;
        if (!catDoc && cleanCatName) {
          catDoc = await Categories.create({
            categoryName: cleanCatName,
            name: cleanCatName,
            hsn_sac: String(hsn_sac || '').trim(),
            tax_rate: 18,
            products: [],
          });
        }
      }
      if (!catDoc) continue;
      categoryId = catDoc._id;

      // Ensure valid productId — match existing category product by name + brand + size
      const bKey = normCatalogKey(brand || '');
      const sKey = normCatalogKey(size || '');
      const targetProdDisplay = size && !String(productName).toLowerCase().includes(String(size).trim().toLowerCase())
        ? `${String(productName).trim()} (${String(size).trim()})`
        : String(productName).trim();

      if ((!productId || !mongoose.Types.ObjectId.isValid(productId)) && catDoc) {
        const matchedProd = catDoc.products.find((p) => {
          const pnKey = normCatalogKey(p.productName);
          const sameName = pnKey === normCatalogKey(productName) || pnKey === normCatalogKey(targetProdDisplay);
          if (!sameName) return false;
          if (bKey && normCatalogKey(p.brand) !== bKey) return false;
          if (sKey && !String(p.description || '').toLowerCase().includes(String(size).trim().toLowerCase()) && pnKey !== normCatalogKey(targetProdDisplay)) {
            return false;
          }
          return true;
        });
        if (matchedProd) productId = matchedProd._id;
      }
      if (!productId || !mongoose.Types.ObjectId.isValid(productId)) {
        productId = new mongoose.Types.ObjectId();
      }

      const existingRate = await VendorRates.findOne({ vendorId, categoryId, productId }).lean();
      const prodInCat = catDoc ? catDoc.products.find((p) =>
        String(p._id) === String(productId) ||
        (normCatalogKey(p.productName) === normCatalogKey(targetProdDisplay) && (!bKey || normCatalogKey(p.brand) === bKey))
      ) : null;

      let effMargin = !isVendorUser && margin !== undefined && margin !== null && margin !== ''
        ? Number(margin)
        : (existingRate?.margin != null
          ? Number(existingRate.margin)
          : (prodInCat?.margin != null ? Number(prodInCat.margin) : (catDoc?.margin != null ? Number(catDoc.margin) : 15)));
      if (!isFinite(effMargin)) effMargin = 15;

      let finalSale = numSale;
      if (!isVendorUser && finalSale !== undefined && !isNaN(finalSale) && finalSale > 0) {
        if ((margin === undefined || margin === null || margin === '') && numBuy > 0) {
          effMargin = Math.round(((finalSale - numBuy) / numBuy) * 10000) / 100;
        }
      } else if (numBuy > 0) {
        // Compute cRate automatically from vRate (numBuy) + Admin-defined margin
        finalSale = computeCRateFromMargin(numBuy, effMargin);
      }

      const rateUpdate = {
        vendorId,
        categoryId,
        productId,
        price: numBuy,
        buyPrice: numBuy,
        margin: effMargin,
        UoM: UoM || 'PCS',
        productName: productName || '',
        description: description || (size ? `Size: ${size}` : ''),
        categoryName: catDoc.categoryName || catDoc.name || categoryName || '',
      };
      if (finalSale !== undefined && !isNaN(finalSale)) rateUpdate.salePrice = finalSale;
      if (brand !== undefined) rateUpdate.brand = String(brand).trim();
      if (size !== undefined) rateUpdate.size = String(size).trim();
      if (itemCode !== undefined) rateUpdate.itemCode = String(itemCode).trim();
      if (hsn_sac !== undefined) rateUpdate.hsn_sac = String(hsn_sac).trim();
      if (supplyType !== undefined) rateUpdate.supplyType = String(supplyType).trim();
      if (panelType !== undefined) rateUpdate.panelType = String(panelType).trim();
      if (variant !== undefined) rateUpdate.variant = String(variant).trim();
      if (coilThickness !== undefined) rateUpdate.coilThickness = String(coilThickness).trim();
      if (coreThickness !== undefined && coreThickness !== null && coreThickness !== '') {
        rateUpdate.coreThickness = Number(coreThickness);
      }

      await VendorRates.findOneAndUpdate(
        { vendorId, categoryId, productId },
        { $set: rateUpdate },
        { upsert: true, new: true }
      );

      // Also ensure product exists in Categories collection with synced cRate & margin
      try {
        const cat = catDoc;
        if (cat) {
          const targetInCat = cat.products.find((p) =>
            String(p._id) === String(productId) ||
            (normCatalogKey(p.productName) === normCatalogKey(targetProdDisplay) && (!bKey || normCatalogKey(p.brand) === bKey))
          );
          if (targetInCat) {
            targetInCat.buyPrice = numBuy;
            targetInCat.margin = effMargin;
            if (finalSale !== undefined && !isNaN(finalSale) && finalSale > 0) {
              targetInCat.salePrice = finalSale;
              targetInCat.price = finalSale;
            }
            if (brand !== undefined && !targetInCat.brand) targetInCat.brand = String(brand).trim();
            if (itemCode !== undefined && !targetInCat.itemCode) targetInCat.itemCode = String(itemCode).trim();
            if (hsn_sac && !targetInCat.hsn_sac) targetInCat.hsn_sac = String(hsn_sac).trim();
            await cat.save();
          } else {
            cat.products.push({
              _id: productId,
              productName: targetProdDisplay,
              brand: String(brand || '').trim(),
              itemCode: String(itemCode || '').trim(),
              description: (description || (size ? `Size: ${size}` : productName)).trim(),
              hsn_sac: String(hsn_sac || cat.hsn_sac || '').trim(),
              UoM: UoM || 'PCS',
              margin: effMargin,
              price: finalSale !== undefined && !isNaN(finalSale) ? finalSale : 0,
              buyPrice: numBuy,
              salePrice: finalSale !== undefined && !isNaN(finalSale) ? finalSale : 0,
              active: true,
            });
            await cat.save();
          }
        }
      } catch (catSyncErr) {
        console.warn('Category product sync warning:', catSyncErr.message);
      }
    }

    res.status(201).json({ success: true, message: 'Vendor Price List Updated' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getVendorRatesById = async (req, res) => {
  try {
    const { Parties, VendorRates, Categories } = getModels(req);
    const { vendorId } = req.params;

    const vendor = await Parties.findById(vendorId).lean();
    if (!vendor) return res.status(404).json({ message: 'Vendor Not Found' });

    const reqRole = String(req.user?.userRole || '').toLowerCase();
    const isVendorUser = ['vendor', 'supplier', 'contractor', 'partner'].some((k) => reqRole.includes(k));
    const rates = await VendorRates.find({ vendorId }).lean();
    const categories = await Categories.find().lean();

    const grouped = {};
    rates.forEach((r) => {
      const cId = String(r.categoryId);
      const cat = categories.find((c) => String(c._id) === cId);
      if (!grouped[cId]) {
        grouped[cId] = {
          categoryId: cId,
          categoryName: cat?.categoryName || cat?.name || r.categoryName || 'Uncategorized',
          products: [],
        };
      }
      const catProd = cat?.products?.find((p) => String(p._id) === String(r.productId));
      const bPrice = r.buyPrice !== undefined && r.buyPrice !== null ? Number(r.buyPrice) : Number(r.price || 0);
      const effMargin = r.margin != null
        ? Number(r.margin)
        : (catProd?.margin != null ? Number(catProd.margin) : (cat?.margin != null ? Number(cat.margin) : 15));
      const rawSale = r.salePrice !== undefined && r.salePrice !== null
        ? Number(r.salePrice)
        : (catProd?.salePrice !== undefined && catProd?.salePrice !== null ? Number(catProd.salePrice) : Number(catProd?.price || 0));
      const sPrice = rawSale > 0 ? rawSale : (bPrice > 0 ? computeCRateFromMargin(bPrice, effMargin) : 0);

      const entry = {
        productId: r.productId,
        productName: r.productName || catProd?.productName || 'Product',
        description: r.description || catProd?.description || '',
        hsn_sac: r.hsn_sac || catProd?.hsn_sac || cat?.hsn_sac || '',
        itemCode: r.itemCode || catProd?.itemCode || '',
        size: r.size || '',
        supplyType: r.supplyType || '',
        price: bPrice,
        buyPrice: bPrice,
        UoM: r.UoM || catProd?.UoM || 'PCS',
        brand: r.brand || catProd?.brand || '',
        panelType: r.panelType || '',
        variant: r.variant || '',
        coilThickness: r.coilThickness || '',
        coreThickness: r.coreThickness || null,
      };
      // Only Admin/non-vendor sees margin & cRate (salePrice); Vendor sees vRate only
      if (!isVendorUser) {
        entry.margin = effMargin;
        entry.salePrice = sPrice;
      }
      grouped[cId].products.push(entry);
    });

    res.json({
      _id: vendor._id,
      vendorName: vendor.name || vendor.vendorName || '',
      contactPerson: vendor.contact_person || vendor.contactPerson || '',
      mobileNo: vendor.mobile || vendor.mobileNo || '',
      email: vendor.email || '',
      vendorGST: vendor.gst || '',
      vendorPAN: vendor.pan || '',
      vendorAddress: vendor.billingAddress?.line1 || vendor.vendorAddress || '',
      billingAddress: vendor.billingAddress || {},
      productsSold: Array.isArray(vendor.productsSold) ? vendor.productsSold : [],
      coilBrands: Array.isArray(vendor.coilBrands) ? vendor.coilBrands : [],
      categoryActivities: Array.isArray(vendor.categoryActivities) ? vendor.categoryActivities : [],
      productCost: Object.values(grouped),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteVendorRates = async (req, res) => {
  try {
    const { VendorRates } = getModels(req);
    const { vendorId } = req.params;
    const categoryId = req.query.categoryId || req.body?.categoryId;
    const productId = req.query.productId || req.body?.productId;
    const brand = req.query.brand || req.body?.brand;
    const panelType = req.query.panelType || req.body?.panelType;
    const variant = req.query.variant || req.body?.variant;

    const filter = { vendorId };
    if (categoryId) filter.categoryId = categoryId;
    if (productId) filter.productId = productId;
    if (brand) filter.brand = brand;
    if (panelType) filter.panelType = panelType;
    if (variant) filter.variant = variant;

    const result = await VendorRates.deleteMany(filter);
    res.json({ success: true, deletedCount: result.deletedCount || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/* ── BULK EXCEL UPLOADS ───────────────────────────────────────────────────── */
exports.generateTemplate = async (req, res) => {
  try {
    const workbook = new ExcelJS.Workbook();

    const vendorsSheet = workbook.addWorksheet('Vendors');
    vendorsSheet.columns = [
      { header: 'VendorName', key: 'vendorName', width: 25 },
      { header: 'MobileNo', key: 'mobileNo', width: 18 },
      { header: 'ContactPerson', key: 'contactPerson', width: 22 },
      { header: 'VendorAddress', key: 'vendorAddress', width: 30 },
      { header: 'VendorGST', key: 'vendorGST', width: 18 },
    ];
    vendorsSheet.addRow({
      vendorName: 'Sample Vendor',
      mobileNo: '9876543210',
      contactPerson: 'John Doe',
      vendorAddress: '123 Industrial Area',
      vendorGST: '',
    });

    const catSheet = workbook.addWorksheet('Categories');
    catSheet.columns = [
      { header: 'CategoryName', key: 'categoryName', width: 25 },
      { header: 'HSN_SAC', key: 'hsn_sac', width: 18 },
    ];
    catSheet.addRow({ categoryName: 'Hardware', hsn_sac: '8413' });

    const prodSheet = workbook.addWorksheet('Products');
    prodSheet.columns = [
      { header: 'CategoryName', key: 'categoryName', width: 25 },
      { header: 'ProductName', key: 'productName', width: 25 },
      { header: 'Description', key: 'description', width: 30 },
      { header: 'UoM', key: 'UoM', width: 12 },
      { header: 'Margin', key: 'margin', width: 12 },
      { header: 'HSN_SAC', key: 'hsn_sac', width: 18 },
      { header: 'Price', key: 'price', width: 12 },
    ];
    prodSheet.addRow({
      categoryName: 'Hardware',
      productName: 'Sample Product',
      description: 'Standard item',
      UoM: 'PCS',
      margin: 15,
      hsn_sac: '8413',
      price: 500,
    });

    const ratesSheet = workbook.addWorksheet('ItemRates');
    ratesSheet.columns = [
      { header: 'VendorMobile', key: 'vendorMobile', width: 18 },
      { header: 'CategoryName', key: 'categoryName', width: 25 },
      { header: 'ProductName', key: 'productName', width: 25 },
      { header: 'Price', key: 'price', width: 12 },
      { header: 'UoM', key: 'UoM', width: 12 },
    ];
    ratesSheet.addRow({
      vendorMobile: '9876543210',
      categoryName: 'Hardware',
      productName: 'Sample Product',
      price: 450,
      UoM: 'PCS',
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Purchase_Bulk_Upload_Template.xlsx');

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.uploadBulk = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { Categories, Parties, VendorRates } = getModels(req);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer);

    // 1. Process Vendors
    const vendorsSheet = workbook.getWorksheet('Vendors') || workbook.getWorksheet(1);
    if (vendorsSheet) {
      vendorsSheet.eachRow(async (row, rowNumber) => {
        if (rowNumber > 1) {
          const name = row.getCell(1).value?.toString().trim();
          const mobile = row.getCell(2).value?.toString().replace(/\D/g, '');
          const contact_person = row.getCell(3).value?.toString().trim();
          const address = row.getCell(4).value?.toString().trim();
          const gst = row.getCell(5).value?.toString().trim().toUpperCase();

          if (name && mobile) {
            const existing = await Parties.findOne({ mobile, type: 'Supplier' });
            if (!existing) {
              const item = new Parties({
                name,
                mobile,
                contact_person: contact_person || name,
                billingAddress: { line1: address || '' },
                gst: gst || '',
                type: 'Supplier',
                active: true,
              });
              await item.save();
            }
          }
        }
      });
    }

    // 2. Process Categories (duplicate-safe normalized lookup)
    const catSheet = workbook.getWorksheet('Categories');
    if (catSheet) {
      for (let i = 2; i <= catSheet.rowCount; i++) {
        const row = catSheet.getRow(i);
        const categoryName = (row.getCell(1).value?.toString() || '').trim().replace(/\s+/g, ' ');
        const hsn_sac = row.getCell(2).value?.toString().trim() || '';
        const gstCell = row.getCell(3).value;
        const tax_rate = parseGstRateVal(gstCell, inferGstForHsn(hsn_sac, 18));

        if (categoryName) {
          const existing = await findCategoryByNormalizedName(Categories, categoryName);
          if (!existing) {
            await Categories.create({
              categoryName,
              name: categoryName,
              hsn_sac,
              tax_rate,
              products: [],
            });
          }
        }
      }
    }

    // 3. Process Products (duplicate-safe normalized lookup: productName + brand)
    const prodSheet = workbook.getWorksheet('Products');
    if (prodSheet) {
      for (let i = 2; i <= prodSheet.rowCount; i++) {
        const row = prodSheet.getRow(i);
        const categoryName = (row.getCell(1).value?.toString() || '').trim().replace(/\s+/g, ' ');
        const productName = (row.getCell(2).value?.toString() || '').trim().replace(/\s+/g, ' ');
        const description = row.getCell(3).value?.toString().trim();
        const UoM = row.getCell(4).value?.toString().trim() || 'PCS';
        const margin = parseFloat(row.getCell(5).value) || 15;
        const hsn_sac = row.getCell(6).value?.toString().trim() || '';
        const price = parseFloat(row.getCell(7).value) || 0;
        const gstCell = row.getCell(8).value;
        const brand = (row.getCell(9).value?.toString() || '').trim().replace(/\s+/g, ' ');
        const itemCode = (row.getCell(10).value?.toString() || '').trim();

        if (categoryName && productName) {
          const cat = await findCategoryByNormalizedName(Categories, categoryName);
          if (cat) {
            const pKey = normCatalogKey(productName);
            const bKey = normCatalogKey(brand);
            const prodExists = (cat.products || []).some(
              (p) => normCatalogKey(p.productName) === pKey && normCatalogKey(p.brand) === bKey
            );
            if (!prodExists) {
              const resolvedHsn = hsn_sac || cat.hsn_sac || '';
              cat.products.push({
                productName,
                brand,
                itemCode,
                description: description || productName,
                UoM,
                margin,
                hsn_sac: resolvedHsn,
                price,
                tax_rate: parseGstRateVal(gstCell, cat.tax_rate ?? inferGstForHsn(resolvedHsn, 18)),
                active: true,
              });
              await cat.save();
            }
          }
        }
      }
    }

    // 4. Process Item Rates
    const ratesSheet = workbook.getWorksheet('ItemRates');
    if (ratesSheet) {
      for (let i = 2; i <= ratesSheet.rowCount; i++) {
        const row = ratesSheet.getRow(i);
        const vendorMobile = row.getCell(1).value?.toString().replace(/\D/g, '');
        const categoryName = row.getCell(2).value?.toString().trim();
        const productName = row.getCell(3).value?.toString().trim();
        const price = parseFloat(row.getCell(4).value);
        const UoM = row.getCell(5).value?.toString().trim() || 'PCS';

        if (vendorMobile && categoryName && productName && !isNaN(price)) {
          const vendor = await Parties.findOne({ mobile: vendorMobile, type: 'Supplier' });
          const cat = await Categories.findOne({
            categoryName: { $regex: new RegExp(`^${categoryName}$`, 'i') },
          });
          if (vendor && cat) {
            const prod = cat.products.find(
              (p) => p.productName.toLowerCase() === productName.toLowerCase()
            );
            if (prod) {
              await VendorRates.findOneAndUpdate(
                { vendorId: vendor._id, categoryId: cat._id, productId: prod._id },
                {
                  $set: {
                    vendorId: vendor._id,
                    categoryId: cat._id,
                    productId: prod._id,
                    price,
                    UoM,
                    productName: prod.productName,
                    categoryName: cat.categoryName,
                  },
                },
                { upsert: true }
              );
            }
          }
        }
      }
    }

    res.json({ success: true, message: 'Bulk upload completed successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * 🌐 Public Customer Catalog (Category → Products → Items with Customer Rate / cRate ONLY)
 * Computes cRate strictly from database records (vRate + Admin margin / stored salePrice).
 * Never exposes vendor buyPrice (vRate), margin %, or supplier details.
 */
exports.getPublicCustomerCatalog = async (req, res) => {
  try {
    const dbConnector = require('../utils/dbConnector');
    const { getTenantModels } = require('../models/TenantModels');
    const dbName = String(
      req.headers['x-tenant-id'] ||
      req.query.dbName ||
      process.env.DEFAULT_TENANT_DB ||
      '41414546483437393441'
    ).trim();

    const conn = await dbConnector.getTenantConnection(dbName);
    const { Categories, Products, VendorRates } = getTenantModels(conn);
    const [cats, invItems, vRates] = await Promise.all([
      Categories.find({}).sort({ categoryName: 1 }).lean(),
      Products.find({ active: { $ne: false } }).sort({ name: 1 }).lean(),
      VendorRates.find({}).sort({ updatedAt: -1 }).lean(),
    ]);

    const catById = new Map();
    const catByKey = new Map();
    cats.forEach((c) => {
      catById.set(String(c._id), c);
      catByKey.set(normCatalogKey(c.categoryName || c.name), c);
    });

    // Build deduplicated public item list with cRate computed from database vRate + Admin margin
    const publicItemsByKey = new Map();
    const upsertPublicItem = (row) => {
      const k = [
        normCatalogKey(row.category),
        normCatalogKey(row.product),
        normCatalogKey(row.name),
        normCatalogKey(row.brand),
      ].join('|');
      const existing = publicItemsByKey.get(k);
      if (!existing || (existing.cRate <= 0 && row.cRate > 0) || (row.cRate > 0 && row.cRate < existing.cRate)) {
        publicItemsByKey.set(k, row);
      }
    };

    // 1. Inventory Master Items (Products collection) -> compute cRate from salePrice/standardRate or buyPrice + margin
    invItems.forEach((it) => {
      const cat = catById.get(String(it.categoryId || '')) || catByKey.get(normCatalogKey(it.categoryName));
      const catName = cat?.categoryName || cat?.name || it.categoryName || 'General';
      const rawDesc = String(it.description || '');
      const prodMatch = rawDesc.match(/^\[Product:\s*([^\]]+)\]/i);
      const prodName = prodMatch ? prodMatch[1].trim() : (cat?.products?.[0]?.productName || it.name || 'Standard');
      const cleanDesc = rawDesc.replace(/^\[Product:\s*([^\]]+)\]\s*/i, '').trim();
      const buyVal = Number(it.buyPrice || 0);
      const marginVal = it.margin != null ? Number(it.margin) : (cat?.margin != null ? Number(cat.margin) : 15);
      let cRate = Number(it.salePrice > 0 ? it.salePrice : (it.standardRate > 0 ? it.standardRate : 0));
      if (cRate <= 0 && buyVal > 0) {
        cRate = computeCRateFromMargin(buyVal, marginVal);
      }
      upsertPublicItem({
        id: String(it._id),
        _id: String(it._id),
        categoryId: String(cat?._id || it.categoryId || ''),
        category: catName,
        categoryName: catName,
        product: prodName,
        name: it.brand ? `${it.name} (${it.brand})` : (it.name || prodName),
        brand: it.brand || '',
        itemCode: it.itemCode || '',
        hsnCode: it.hsn_sac || cat?.hsn_sac || '',
        hsn_sac: it.hsn_sac || cat?.hsn_sac || '',
        gstRate: it.tax_rate != null ? Number(it.tax_rate) : (cat?.tax_rate != null ? Number(cat.tax_rate) : 18),
        tax_rate: it.tax_rate != null ? Number(it.tax_rate) : (cat?.tax_rate != null ? Number(cat.tax_rate) : 18),
        unit: it.unit || 'PCS',
        description: cleanDesc,
        cRate,
      });
    });

    // 2. VendorRates (vRate + Admin-defined margin => cRate) — NEVER exposes buyPrice/vendorId/margin
    vRates.forEach((vr) => {
      const cat = catById.get(String(vr.categoryId || '')) || catByKey.get(normCatalogKey(vr.categoryName));
      const catName = cat?.categoryName || cat?.name || vr.categoryName || 'General';
      const catProd = cat?.products?.find((p) => String(p._id) === String(vr.productId));
      const vRateVal = Number(vr.buyPrice > 0 ? vr.buyPrice : (vr.price || 0));
      const effMargin = vr.margin != null
        ? Number(vr.margin)
        : (catProd?.margin != null ? Number(catProd.margin) : (cat?.margin != null ? Number(cat.margin) : 15));
      let cRate = Number(vr.salePrice > 0 ? vr.salePrice : (catProd?.salePrice > 0 ? catProd.salePrice : (catProd?.price > 0 ? catProd.price : 0)));
      if (cRate <= 0 && vRateVal > 0) {
        cRate = computeCRateFromMargin(vRateVal, effMargin);
      }
      if (cRate <= 0) return;

      const rawName = String(vr.productName || catProd?.productName || 'Item').trim();
      let finalCat = catName;
      let baseProd = rawName.includes('|') ? rawName.split('|')[0].trim() : rawName;
      let specBase = rawName;
      const pufMapped = resolvePufPanelHierarchy(catName, rawName, {
        supplyType: vr.supplyType,
        panelType: vr.panelType,
        variant: vr.variant,
        brand: vr.brand,
        coilThickness: vr.coilThickness,
        coreThickness: vr.coreThickness,
      });
      if (pufMapped) {
        finalCat = pufMapped.category;
        baseProd = pufMapped.product;
        specBase = pufMapped.spec;
      }

      const specLabel = vr.size
        ? `${specBase}${specBase.toLowerCase().includes(vr.size.toLowerCase()) ? '' : ` (${vr.size})`}`
        : specBase;
      const fullLabel = vr.brand && !specLabel.toLowerCase().includes(vr.brand.toLowerCase())
        ? `${specLabel} - ${vr.brand}`
        : specLabel;

      upsertPublicItem({
        id: String(vr.productId || vr._id),
        _id: String(vr.productId || vr._id),
        categoryId: String(cat?._id || vr.categoryId || ''),
        category: finalCat,
        categoryName: finalCat,
        product: baseProd,
        name: fullLabel,
        brand: vr.brand || catProd?.brand || '',
        itemCode: vr.itemCode || catProd?.itemCode || '',
        hsnCode: vr.hsn_sac || catProd?.hsn_sac || cat?.hsn_sac || '',
        hsn_sac: vr.hsn_sac || catProd?.hsn_sac || cat?.hsn_sac || '',
        gstRate: catProd?.tax_rate != null ? Number(catProd.tax_rate) : (cat?.tax_rate != null ? Number(cat.tax_rate) : 18),
        tax_rate: catProd?.tax_rate != null ? Number(catProd.tax_rate) : (cat?.tax_rate != null ? Number(cat.tax_rate) : 18),
        unit: vr.UoM || catProd?.UoM || 'PCS',
        description: vr.description || catProd?.description || '',
        cRate,
      });
    });

    // 3. Category Products (Tier 2 Categories.products[]) with cRate from salePrice/price or buyPrice + margin
    cats.forEach((c) => {
      const catId = String(c._id);
      const catName = c.categoryName || c.name || 'Category';
      (c.products || [])
        .filter((p) => p.active !== false)
        .forEach((p) => {
          const buyVal = Number(p.buyPrice || 0);
          const marginVal = p.margin != null ? Number(p.margin) : (c.margin != null ? Number(c.margin) : 15);
          let cRate = Number(p.salePrice > 0 ? p.salePrice : (p.price > 0 ? p.price : 0));
          if (cRate <= 0 && buyVal > 0) {
            cRate = computeCRateFromMargin(buyVal, marginVal);
          }
          const rawName = String(p.productName || 'Product').trim();
          let finalCat = catName;
          let baseProd = rawName.includes('|') ? rawName.split('|')[0].trim() : rawName;
          let specBase = rawName;
          const pufMapped = resolvePufPanelHierarchy(catName, rawName, { brand: p.brand });
          if (pufMapped) {
            finalCat = pufMapped.category;
            baseProd = pufMapped.product;
            specBase = pufMapped.spec;
          }
          const label = p.brand && !specBase.toLowerCase().includes(p.brand.toLowerCase())
            ? `${specBase} (${p.brand})`
            : specBase;
          upsertPublicItem({
            id: String(p._id),
            _id: String(p._id),
            categoryId: catId,
            category: finalCat,
            categoryName: finalCat,
            product: baseProd,
            name: label,
            brand: p.brand || '',
            itemCode: p.itemCode || '',
            hsnCode: p.hsn_sac || c.hsn_sac || '',
            hsn_sac: p.hsn_sac || c.hsn_sac || '',
            gstRate: p.tax_rate != null ? Number(p.tax_rate) : (c.tax_rate != null ? Number(c.tax_rate) : 18),
            tax_rate: p.tax_rate != null ? Number(p.tax_rate) : (c.tax_rate != null ? Number(c.tax_rate) : 18),
            unit: p.UoM || 'PCS',
            description: p.description || '',
            cRate,
          });
        });
    });

    const itemList = Array.from(publicItemsByKey.values());
    const mergedCatsMap = new Map();
    cats.forEach((c) => {
      const rawCatName = c.categoryName || c.name || 'Category';
      const pufCat = resolvePufPanelHierarchy(rawCatName, '', {});
      const cName = pufCat ? pufCat.category : rawCatName;
      const cKey = normCatalogKey(cName);
      const matchedItems = itemList.filter((it) => normCatalogKey(it.categoryName) === cKey);
      const existing = mergedCatsMap.get(cKey);
      if (existing) {
        if (!existing.hsnCode && c.hsn_sac) {
          existing.hsnCode = c.hsn_sac;
          existing.hsn_sac = c.hsn_sac;
        }
        return;
      }
      mergedCatsMap.set(cKey, {
        _id: String(c._id),
        name: cName,
        categoryName: cName,
        hsnCode: c.hsn_sac || '',
        hsn_sac: c.hsn_sac || '',
        gstRate: c.tax_rate != null ? Number(c.tax_rate) : 18,
        tax_rate: c.tax_rate != null ? Number(c.tax_rate) : 18,
        description: c.description || '',
        products: [...new Set(matchedItems.map((it) => it.product).filter(Boolean))],
        items: matchedItems,
      });
    });
    const outCats = Array.from(mergedCatsMap.values());

    res.json({ success: true, source: 'database', categories: outCats, items: itemList });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
