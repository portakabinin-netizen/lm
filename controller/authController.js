const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const userMaster = require("../models/userMaster");
const jwt = require("jsonwebtoken");
const { formatMobile } = require("../middleware/validateAuth");
const externalService = require("../utils/externalService");
const tenantSecurity = require("../utils/tenantSecurity");
const mongoProvisioner = require("../utils/mongoProvisioner");
const messagingService = require("../utils/messagingService");
const emailService = require("../utils/emailService");

const otpStore = {};

function generateOtp(length = 6) {
    return Math.floor(Math.pow(10, length - 1) + Math.random() * 9 * Math.pow(10, length - 1)).toString();
}

const sendOTPExternal = messagingService.sendOTP;

exports.healthCheck = async (req, res) => {
    const isDBConnected = mongoose.connection.readyState === 1;
    res.status(isDBConnected ? 200 : 503).json({ online: true, database: isDBConnected ? "connected" : "disconnected", timestamp: new Date() });
};

exports.sendOtp = async (req, res) => {
    try {
        const { mobile, purpose = "register", dbName, referenceMobile } = req.body;
        if (!mobile) return res.status(400).json({ error: "mobile required" });
        const otp = generateOtp(6);
        const mobileData = formatMobile(mobile);
        if (!mobileData) {
            return res.status(400).json({ error: "Invalid mobile number format. 10 digits required." });
        }
        const formatted = mobileData.with91;
        const cleanMobile = mobileData.plain; // Last 10 digits
        // 🚀 PROACTIVE CHECK: Don't send OTP if user is already registered
        if (purpose === "register") {
            const exists = await userMaster.exists({ userMobile: cleanMobile });
            if (exists) {
                return res.status(400).json({ error: "Mobile number already registered. Please Login." });
            }
        } else if (purpose === "reset") {
            const exists = await userMaster.exists({ userMobile: cleanMobile });
            if (!exists) {
                return res.status(404).json({ error: "Mobile number not found." });
            }
        }

        // 🚀 RESOLVE TENANT: Identify which corporate this user / party belongs to
        let targetDbName = dbName || req.headers["x-tenant-id"] || "";
        if (!targetDbName && referenceMobile) {
            const cleanRef = String(referenceMobile).replace(/\D/g, "").slice(-10);
            if (/^[6-9]\d{9}$/.test(cleanRef)) {
                const refUser = await userMaster.findOne({ userMobile: cleanRef, userActive: true }).lean();
                const firstActiveCorp = refUser?.accessCorporate?.find(c => c.isActive !== false && c.dbName);
                if (firstActiveCorp) targetDbName = firstActiveCorp.dbName;
            }
        }
        if (!targetDbName) {
            const user = await userMaster.findOne({ userMobile: cleanMobile }).lean();
            if (user && user.accessCorporate && user.accessCorporate.length > 0) {
                targetDbName = user.accessCorporate[0].dbName;
            }
        }
        if (!targetDbName && (purpose === "portal_login" || purpose === "vendor_client_login")) {
            targetDbName = DEFAULT_VENDOR_TENANT_DB;
        }

        // For Vendor/Client WhatsApp OTP login, verify active account exists before dispatching OTP
        if ((purpose === "portal_login" || purpose === "vendor_client_login") && targetDbName) {
            try {
                const dbConnector = require("../utils/dbConnector");
                const { getTenantModels } = require("../models/TenantModels");
                let checkDbNames = [targetDbName];
                if (referenceMobile) {
                    const cleanRef = String(referenceMobile).replace(/\D/g, "").slice(-10);
                    const refUser = await userMaster.findOne({ userMobile: cleanRef, userActive: true }).lean();
                    if (!refUser || !refUser.accessCorporate?.length) {
                        return res.status(404).json({ error: "Reference staff mobile must belong to an active registered staff member." });
                    }
                    checkDbNames = refUser.accessCorporate.filter(c => c.isActive !== false && c.dbName).map(c => c.dbName);
                }
                const mobileRegex = new RegExp(cleanMobile.split("").join("\\D*") + "\\D*$");
                const formats = [cleanMobile, `0${cleanMobile}`, `91${cleanMobile}`, `+91${cleanMobile}`];
                let foundActive = false;
                let foundInactive = false;
                for (const cDb of checkDbNames) {
                    const conn = await dbConnector.getTenantConnection(cDb);
                    const models = getTenantModels(conn);
                    const party = await models.Parties.findOne({ mobile: mobileRegex }).lean();
                    if (party) {
                        if (party.active === false) foundInactive = true;
                        else { foundActive = true; targetDbName = cDb; break; }
                    }
                    const emp = await models.Employees.findOne({ mobile: mobileRegex }).lean();
                    if (emp) {
                        if (emp.active !== true) foundInactive = true;
                        else { foundActive = true; targetDbName = cDb; break; }
                    }
                    const lead = await models.Leads.findOne({ sender_mobile: { $in: formats } }).lean();
                    if (lead) {
                        const badStatus = ["lost", "rejected", "cancelled", "inactive", "closed"].includes(String(lead.status || "").toLowerCase());
                        if (badStatus) foundInactive = true;
                        else { foundActive = true; targetDbName = cDb; break; }
                    }
                }
                if (!foundActive) {
                    return res.status(foundInactive ? 403 : 404).json({
                        error: foundInactive
                            ? "Your account is inactive. Only active Vendor/Client/Employee accounts can log in."
                            : "Mobile number not found in active Vendor, Client, or Employee records."
                    });
                }
            } catch (lookupErr) {
                console.warn("⚠️ Portal OTP active-check warning:", lookupErr.message);
            }
        }

        // 1. Try to fetch Tenant Config from MongoDB
        let config = null;
        if (targetDbName) {
            try {
                const dbConnector = require("../utils/dbConnector");
                const { getTenantModels } = require("../models/TenantModels");
                const conn = await dbConnector.getTenantConnection(targetDbName);
                const { ProfileMaster } = getTenantModels(conn);
                const profile = await ProfileMaster.findOne({}).lean();
                config = profile?.apiUrls || null;
            } catch (terr) {
                console.error(`⚠️ Tenant config lookup failed for ${targetDbName}:`, terr.message);
            }
        }

        // 2. 🚀 GLOBAL FALLBACK: If no tenant config or inactive, use .env (Registration/Reset/Portal Login)
        if (!config || !config.whatsapp_meta?.isActive) {
            config = {
                whatsapp_meta: {
                    token: process.env.WHATSAPP_TOKEN,
                    phone_number_id: process.env.PHONE_NUMBER_ID,
                    url: process.env.WHATSAPP_URL || "https://graph.facebook.com/v25.0",
                    templates: [
                        { purpose: "register", template_id: process.env.WHATSAPP_REGISTER_TEMPLATE || process.env.MSG91_WHATSAPP_TEMPLATE_ID || "hipk_singup" },
                        { purpose: "portal_login", template_id: process.env.WHATSAPP_REGISTER_TEMPLATE || process.env.MSG91_WHATSAPP_TEMPLATE_ID || "hipk_singup" },
                        { purpose: "reset", template_id: process.env.WHATSAPP_RESET_TEMPLATE || process.env.MSG91_WHATSAPP_TEMPLATE_ID || "hipk_singup" }
                    ],
                    isActive: !!process.env.WHATSAPP_TOKEN
                },
                msg91: {
                    authkey: process.env.MSG91_API_KEY,
                    sender_id: process.env.MSG91_SENDER_ID || "portakabin",
                    template_id: process.env.MSG91_TEMPLATE_ID,
                    isActive: !!process.env.MSG91_API_KEY
                }
            };
        }

        otpStore[formatted] = { otp, expiresAt: Date.now() + 5 * 60 * 1000, purpose };

        const result = await sendOTPExternal(formatted, otp, "whatsapp", config, purpose);

        if (!result.success) {
            return res.status(500).json({ error: result.message || "Failed to send OTP" });
        }

        return res.json({
            success: true,
            message: result.message,
            toast: result.message
        });
    } catch (err) {
        console.error("🔴 sendOtp Error:", err.message);
        return res.status(500).json({ error: err.message });
    }
};

exports.verifyOtp = (req, res) => {
    try {
        const { mobile, otp } = req.body;
        const mObj = formatMobile(mobile);
        if (!mObj) return res.status(400).json({ error: "Invalid mobile number" });
        const formatted = mObj.with91;
        const record = otpStore[formatted];

        if (!record || record.expiresAt < Date.now() || String(record.otp) !== String(otp || "").trim()) {
            return res.status(400).json({ error: !record ? "Invalid OTP" : (record.expiresAt < Date.now() ? "OTP expired" : "Invalid OTP") });
        }

        delete otpStore[formatted];
        return res.json({ success: true });
    } catch (err) { return res.status(500).json({ error: err.message }); }
};

exports.searchlinkCorp = async (req, res) => {
    try {
        const { query } = req.body;
        const searchCriteria = { userRole: "CorpAdmin" };
        
        if (query) {
            searchCriteria["accessCorporate.corporateName"] = { $regex: new RegExp(query, "i") };
        }
        
        const results = await userMaster.find(
            searchCriteria,
            { "accessCorporate": 1, userDisplayName: 1, userEmail: 1 }
        ).lean();

        const flatResults = [];
        results.forEach(r => {
            if (r.accessCorporate) {
                r.accessCorporate.forEach(corp => {
                    if (!query || (corp.corporateName && corp.corporateName.match(new RegExp(query, "i")))) {
                        flatResults.push({
                            ...corp,
                            corporateName: corp.corporateName || "Unknown",
                            adminName: r.userDisplayName,
                            _id: r._id, // Owner Admin ID
                            dbName: corp.dbName
                        });
                    }
                });
            }
        });

        return res.json({ success: true, data: flatResults });
    } catch (err) { return res.status(500).json({ error: err.message }); }
};

exports.register = async (req, res) => {
    try {
        const data = req.body;

        // 🚀 NORMALIZE: Ensure mobile is exactly 10 digits for consistent duplicate checking
        const cleanMobile = String(data.userMobile || "").replace(/\D/g, "").slice(-10);
        if (cleanMobile.length !== 10) return res.status(400).json({ success: false, message: "Invalid mobile number" });

        if (await userMaster.findOne({ userMobile: cleanMobile })) {
            return res.status(400).json({ success: false, message: "Mobile number already registered" });
        }

        let newUserPayload = { ...data, userMobile: cleanMobile, userActive: true };

        // Normalize: if frontend sends nested accessCorporate or linkedCorporate, pull it to top for logic
        const corpData = data.accessCorporate || data.linkedCorporate || {};

        if (data.userRole === "CorpAdmin") {
            const pan = corpData.corporatePAN || data.corporatePAN || "DEFAULT_PAN";

            const validation = require("../utils/validationHelper");
            if (!validation.isValidPAN(pan)) {
                return res.status(400).json({ success: false, message: "Valid 10-character PAN required for Corporate registration" });
            }

            const dbName = tenantSecurity.encodeDbName(pan);

            // 🚀 ISOLATION CHECK: One CorpAdmin per Database/PAN
            const existing = await userMaster.findOne({
                "accessCorporate.dbName": dbName,
                userRole: "CorpAdmin"
            });
            if (existing) {
                return res.status(400).json({
                    success: false,
                    message: `A Corporate with PAN ${pan} is already registered. Please Login or use a different PAN.`
                });
            }

            newUserPayload.accessCorporate = [{
                corporateName: corpData.corporateName || data.corporateName,
                corporatePAN: pan,
                dbName: dbName,
                locationId: null,
                isActive: true
            }];
        } else {
            const pan = corpData.corporatePAN || data.corporatePAN;
            let targetDbName = corpData.dbName || data.dbName;

            if (pan) {
                targetDbName = tenantSecurity.encodeDbName(pan);
                const owner = await userMaster.findOne({
                    "accessCorporate.dbName": targetDbName,
                    userRole: "CorpAdmin"
                }).lean();

                if (!owner) {
                    return res.status(400).json({ success: false, message: "Invalid Corporate PAN. Company not found." });
                }

                newUserPayload.accessCorporate = [{
                    corporateName: owner.accessCorporate?.[0]?.corporateName,
                    corporatePAN: pan,
                    dbName: targetDbName,
                    locationId: corpData.locationId || null,
                    isActive: true
                }];
            } else {
                return res.status(400).json({ success: false, message: "Corporate PAN required for staff registration" });
            }
        }

        const newUser = new userMaster(newUserPayload);
        await newUser.save();

        if (data.userRole === "CorpAdmin") {
            // 🚀 Trigger Remote Provisioning with Profile Seeding
            try {
                const pan = data.corporatePAN || "DEFAULT_PAN";
                const dbName = tenantSecurity.encodeDbName(pan);

                const profileData = {
                    corporateName: data.corporateName,
                    corporatePAN: pan,
                    corporateEmail: data.userEmail,
                    corporateActive: true
                };

                await mongoProvisioner.provisionDatabase(dbName, profileData);
            } catch (perr) {
                console.error("Critical: Provisioning failed:", perr.message);
                // We proceed but log the error - the admin might need to retry setup from UI
            }
        } else if (["Project", "Sales", "Finance"].includes(data.userRole)) {
            // 👷 Auto-create Employee Record for managed roles
            try {
                const dbConnector = require("../utils/dbConnector");
                const { getTenantModels } = require("../models/TenantModels");
                const targetDbName = newUserPayload.accessCorporate?.[0]?.dbName;
                
                if (targetDbName) {
                    const tenantConnection = await dbConnector.getTenantConnection(targetDbName);
                    const models = getTenantModels(tenantConnection);
                    
                    // Check if employee already exists
                    const existingEmp = await models.Employees.findOne({ mobile: cleanMobile });
                    if (!existingEmp) {
                        const newEmp = new models.Employees({
                            name: data.userDisplayName,
                            mobile: cleanMobile,
                            role: data.userRole,
                            active: true,
                            addresses: data.addresses,
                            user_id: newUser._id,
                            userRole: data.userRole,
                            employmentHistory: [{
                                joinDate: new Date(),
                                daily_rate: data.daily_rate || 0,
                                monthly_rate: data.monthly_rate || 0,
                                shiftStartTime: data.shiftStartTime || "08:00",
                                shiftHours: data.shiftHours || 8,
                                groupName: data.groupName || "MANG",
                                shiftName: data.shiftName || "Morning",
                                active: true,
                                notes: "Initial registration"
                            }]
                        });
                        await newEmp.save();
                        console.log(`Auto-created employee record for ${data.userDisplayName} in ${targetDbName}`);
                    } else {
                        // Employee already exists, link them!
                        existingEmp.user_id = newUser._id;
                        existingEmp.userRole = data.userRole;
                        await existingEmp.save();
                        console.log(`Linked existing employee record for ${data.userDisplayName} in ${targetDbName} to userMaster`);
                    }
                }
            } catch (empErr) {
                console.error("Failed to auto-create or link employee record:", empErr.message);
            }
        }
        // 💸 Auto-create Petty Cash Book on registration for every registered user
        try {
            const dbConnector = require("../utils/dbConnector");
            const { getTenantModels } = require("../models/TenantModels");
            const financeCtrl = require("./FinanceController");
            const targetDbName = newUserPayload.accessCorporate?.[0]?.dbName;
            if (targetDbName) {
                const tenantConnection = await dbConnector.getTenantConnection(targetDbName);
                const models = getTenantModels(tenantConnection);
                await financeCtrl.ensureLedgerFolioInternal(models, {
                    name: `Petty Cash - ${newUser.userDisplayName}`,
                    group: "Cash-in-hand",
                    nature: "Dr",
                    refId: newUser._id,
                    refType: "User"
                });
                console.log(`Auto-created Petty Cash Book on registration for ${newUser.userDisplayName} in ${targetDbName}`);
            }
        } catch (pcErr) {
            console.error("Failed to auto-create Petty Cash Book on registration:", pcErr.message);
        }

        return res.status(201).json({ success: true, message: "User registered", userId: newUser._id });
    } catch (err) {
        console.error("🔴 Registration Error:", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.login = async (req, res) => {
    try {
        const { mobile, password, corporateId: targetCorpId } = req.body;
        if (!mobile || !password) return res.status(400).json({ success: false, message: "Mobile and password required" });

        const cleanMobile = String(mobile || "").replace(/\D/g, "").slice(-10);
        const user = await userMaster.findOne({ userMobile: cleanMobile, userActive: true });

        if (!user || !user.userPassword) {
            // Fallback: check tenant Parties (type: 'Supplier') for Vendor Portal password login
            const vendorResp = await tryVendorPasswordLogin(req, cleanMobile, password);
            if (vendorResp) return res.json(vendorResp);
            return res.status(401).json({ success: false, message: "Invalid credentials" });
        }

        const isMatch = await bcrypt.compare(password, user.userPassword);
        if (!isMatch) {
            const vendorResp = await tryVendorPasswordLogin(req, cleanMobile, password);
            if (vendorResp) return res.json(vendorResp);
            return res.status(401).json({ success: false, message: "Invalid credentials" });
        }

        const list = user.accessCorporate || [];
        if (list.length === 0) return res.status(403).json({ success: false, message: "User not linked with any corporate" });

        // If targetCorpId is provided, try to find it, else default to first
        let activeLink = list[0];
        if (targetCorpId) {
            activeLink = list.find(l => String(l._id) === String(targetCorpId) || l.dbName === targetCorpId) || list[0];
        }

        const corpId = String(activeLink._id || activeLink.corporateId || activeLink.dbName);
        const token = jwt.sign({
            userId: String(user._id),
            userRole: user.userRole,
            corporateId: corpId,
            dbName: activeLink.dbName,
            locationId: activeLink.locationId || null,
            corporateName: activeLink.corporateName || "",
            userEmail: user.userEmail || "",
            userDisplayName: user.userDisplayName || "",
            accessAllow: true
        }, process.env.JWT_SECRET, { expiresIn: "90d" });

        return res.json({
            success: true, token, userSession: {
                token,
                userId: String(user._id),
                userRole: user.userRole,
                corporateId: corpId,
                dbName: activeLink.dbName,
                corporateName: activeLink.corporateName || "",
                corporatePAN: activeLink.corporatePAN || "",
                userEmail: user.userEmail || "",
                CorpProfileImage: activeLink.CorpProfileImage || "",
                locationId: activeLink.locationId || null,
                userDisplayName: user.userDisplayName,
                userProfileImage: user.userProfileImage || "",
                mobile: user.userMobile,
                accessCorporate: list, // Return all so UI can switch
                accessAllow: true
            }
        });
    } catch (err) {
        console.error("Login Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

const DEFAULT_VENDOR_TENANT_DB = process.env.DEFAULT_TENANT_DB || "41414546483437393441";

async function resolveVendorTenantContext(req) {
    const dbConnector = require("../utils/dbConnector");
    const { getTenantModels } = require("../models/TenantModels");
    const dbName = String(
        req.headers["x-tenant-id"] ||
        req.body?.dbName ||
        req.query?.dbName ||
        DEFAULT_VENDOR_TENANT_DB
    ).trim();
    const conn = await dbConnector.getTenantConnection(dbName);
    const models = getTenantModels(conn);
    let corporateName = "";
    try {
        const profile = await models.ProfileMaster.findOne({}).lean();
        corporateName = profile?.corporateName || "";
    } catch (_) {}
    if (!corporateName) {
        try {
            const owner = await userMaster.findOne({ "accessCorporate.dbName": dbName }).lean();
            const link = owner?.accessCorporate?.find((c) => c.dbName === dbName);
            corporateName = link?.corporateName || "portakabin.in";
        } catch (_) {
            corporateName = "portakabin.in";
        }
    }
    return { dbName, models, corporateName };
}

function buildVendorAuthPayload(vendor, dbName, corporateName, cleanMobile) {
    const token = jwt.sign({
        userId: String(vendor._id),
        userRole: "Vendor",
        corporateId: dbName,
        dbName,
        corporateName,
        userEmail: vendor.email || "",
        userDisplayName: vendor.name,
        ownMobile: cleanMobile,
        isVendorPortal: true,
        accessAllow: true
    }, process.env.JWT_SECRET, { expiresIn: "90d" });

    return {
        success: true,
        token,
        userSession: {
            token,
            userId: String(vendor._id),
            userRole: "Vendor",
            corporateId: dbName,
            dbName,
            corporateName,
            userDisplayName: vendor.name,
            name: vendor.name,
            mobile: vendor.mobile || cleanMobile,
            email: vendor.email || "",
            isVendorPortal: true,
            accessAllow: true
        }
    };
}

async function tryVendorPasswordLogin(req, cleanMobile, password) {
    try {
        const { dbName, models, corporateName } = await resolveVendorTenantContext(req);
        const mobileRegex = new RegExp(cleanMobile.slice(-10).split("").join("\\D*") + "\\D*$");
        const formats = [cleanMobile, `0${cleanMobile}`, `91${cleanMobile}`, `+91${cleanMobile}`];

        // 1. Vendor (Parties Supplier)
        const vendor = await models.Parties.findOne({
            mobile: mobileRegex,
            type: "Supplier",
            active: { $ne: false }
        }).select("+passwordHash");
        if (vendor && vendor.passwordHash) {
            const ok = await bcrypt.compare(password, vendor.passwordHash);
            if (ok) return buildVendorAuthPayload(vendor, dbName, corporateName, cleanMobile);
        }

        // 2. Client (Parties Client)
        const client = await models.Parties.findOne({
            mobile: mobileRegex,
            type: "Client",
            active: { $ne: false }
        }).select("+passwordHash");
        if (client && client.passwordHash) {
            const ok = await bcrypt.compare(password, client.passwordHash);
            if (ok) {
                const token = jwt.sign({
                    userId: String(client._id),
                    userRole: "Client",
                    corporateId: dbName,
                    dbName,
                    corporateName,
                    userEmail: client.email || "",
                    userDisplayName: client.name,
                    ownMobile: cleanMobile,
                    isGuest: true,
                    accessAllow: true
                }, process.env.JWT_SECRET, { expiresIn: "90d" });
                return {
                    success: true,
                    token,
                    userSession: {
                        token, userId: String(client._id), userRole: "Client", corporateId: dbName, dbName, corporateName,
                        userDisplayName: client.name, name: client.name, mobile: client.mobile || cleanMobile,
                        email: client.email || "", ledgerId: client.ledgerId ? String(client.ledgerId) : null,
                        hasPassword: true, mustSetPassword: false, isGuest: true, accessAllow: true
                    }
                };
            }
        }

        // 3. Employee (Employees active: true)
        const emp = await models.Employees.findOne({
            mobile: mobileRegex,
            active: true
        }).select("+passwordHash");
        if (emp && emp.passwordHash) {
            const ok = await bcrypt.compare(password, emp.passwordHash);
            if (ok) {
                const token = jwt.sign({
                    userId: String(emp._id),
                    userRole: "Staff",
                    corporateId: dbName,
                    dbName,
                    locationId: emp.locationId || null,
                    corporateName,
                    userDisplayName: emp.name,
                    ownMobile: cleanMobile,
                    isGuest: true,
                    accessAllow: true
                }, process.env.JWT_SECRET, { expiresIn: "90d" });
                return {
                    success: true,
                    token,
                    userSession: {
                        token, userId: String(emp._id), userRole: "Staff", corporateId: dbName, dbName, corporateName,
                        locationId: emp.locationId || null, userDisplayName: emp.name, name: emp.name,
                        userProfileImage: emp.photo_url || "", mobile: emp.mobile || cleanMobile,
                        ledgerId: emp.ledgerId ? String(emp.ledgerId) : null,
                        hasPassword: true, mustSetPassword: false, isGuest: true, accessAllow: true
                    }
                };
            }
        }

        // 4. Client Lead (Leads active)
        const lead = await models.Leads.findOne({ sender_mobile: { $in: formats } }).select("+passwordHash");
        const isInactiveLead = lead && ["lost", "rejected", "cancelled", "inactive", "closed"].includes(String(lead.status || "").toLowerCase());
        if (lead && !isInactiveLead && lead.passwordHash) {
            const ok = await bcrypt.compare(password, lead.passwordHash);
            if (ok) {
                const token = jwt.sign({
                    userId: String(lead._id),
                    userRole: "Client",
                    corporateId: dbName,
                    dbName,
                    corporateName,
                    userDisplayName: lead.sender_name,
                    ownMobile: cleanMobile,
                    isGuest: true,
                    accessAllow: true
                }, process.env.JWT_SECRET, { expiresIn: "90d" });
                return {
                    success: true,
                    token,
                    userSession: {
                        token, userId: String(lead._id), userRole: "Client", corporateId: dbName, dbName, corporateName,
                        userDisplayName: lead.sender_name, name: lead.sender_name, mobile: cleanMobile,
                        email: lead.sender_email || "", ledgerId: lead.ledgerId ? String(lead.ledgerId) : null,
                        hasPassword: true, mustSetPassword: false, isGuest: true, accessAllow: true
                    }
                };
            }
        }

        return null;
    } catch (err) {
        console.warn("Portal password login lookup notice:", err.message);
        return null;
    }
}

exports.vendorLogin = async (req, res) => {
    try {
        const { mobile, password } = req.body;
        if (!mobile || !password) {
            return res.status(400).json({ success: false, message: "Mobile and password required" });
        }
        const cleanMobile = String(mobile).replace(/\D/g, "").slice(-10);
        if (!/^[6-9]\d{9}$/.test(cleanMobile)) {
            return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number." });
        }
        const payload = await tryVendorPasswordLogin(req, cleanMobile, password);
        if (!payload) {
            return res.status(401).json({ success: false, message: "Invalid vendor mobile or password." });
        }
        return res.json(payload);
    } catch (err) {
        console.error("Vendor Login Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.vendorRegister = async (req, res) => {
    try {
        const {
            name,
            vendorName,
            contact_person,
            contactPerson,
            mobile,
            mobileNo,
            email,
            gst,
            vendorGST,
            pan,
            vendorPAN,
            billingAddress,
            password,
            productsSold,
        } = req.body;

        const cleanName = String(name || vendorName || "").trim();
        const cleanMobile = String(mobile || mobileNo || "").replace(/\D/g, "").slice(-10);
        if (!cleanName) {
            return res.status(400).json({ success: false, message: "Vendor / company name is required." });
        }
        if (!/^[6-9]\d{9}$/.test(cleanMobile)) {
            return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number." });
        }
        if (!password || String(password).length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters." });
        }

        const { dbName, models, corporateName } = await resolveVendorTenantContext(req);
        const mobileRegex = new RegExp(cleanMobile.slice(-10).split("").join("\\D*") + "\\D*$");

        let vendor = await models.Parties.findOne({
            mobile: mobileRegex,
            type: "Supplier"
        }).select("+passwordHash");

        if (vendor && vendor.passwordHash) {
            return res.status(409).json({
                success: false,
                message: "This mobile number is already registered as a Vendor. Please login."
            });
        }

        const passwordHash = await bcrypt.hash(String(password), 10);
        const normalizedAddr = typeof billingAddress === "object" && billingAddress
            ? billingAddress
            : { line1: String(req.body.vendorAddress || "").trim(), city: String(req.body.vendorCity || "").trim() };

        if (vendor) {
            // Existing supplier in Parties without portal password -> claim account cleanly
            if (!vendor.name) vendor.name = cleanName;
            if (contact_person || contactPerson) vendor.contact_person = String(contact_person || contactPerson).trim();
            if (email) vendor.email = String(email).trim().toLowerCase();
            if (gst || vendorGST) vendor.gst = String(gst || vendorGST).trim().toUpperCase();
            if (pan || vendorPAN) vendor.pan = String(pan || vendorPAN).trim().toUpperCase();
            if (Object.values(normalizedAddr).some(Boolean)) {
                vendor.billingAddress = { ...(vendor.billingAddress || {}), ...normalizedAddr };
            }
            if (Array.isArray(productsSold) && productsSold.length) vendor.productsSold = productsSold;
            vendor.passwordHash = passwordHash;
            vendor.active = true;
            await vendor.save();
        } else {
            vendor = new models.Parties({
                name: cleanName,
                contact_person: String(contact_person || contactPerson || cleanName).trim(),
                mobile: cleanMobile,
                email: email ? String(email).trim().toLowerCase() : "",
                gst: String(gst || vendorGST || "").trim().toUpperCase(),
                pan: String(pan || vendorPAN || "").trim().toUpperCase(),
                billingAddress: normalizedAddr,
                type: "Supplier",
                active: true,
                passwordHash,
                productsSold: Array.isArray(productsSold) ? productsSold : [],
            });
            await vendor.save();

            // Auto-create Sundry Creditors ledger (same as UserCorpController.manageSuppliers)
            try {
                const FinanceController = require("./FinanceController");
                const ledger = await FinanceController.ensureLedgerFolioInternal(models, {
                    ledgerName: vendor.name,
                    groupName: "Sundry Creditors",
                    parentGroup: "Current Liabilities",
                    refId: vendor._id,
                    refType: "Vendor",
                    nature: "Cr",
                });
                if (ledger) {
                    vendor.ledgerId = ledger._id;
                    await vendor.save();
                }
            } catch (ledgerErr) {
                console.warn("Vendor auto-ledger warning:", ledgerErr.message);
            }
        }

        return res.status(201).json(buildVendorAuthPayload(vendor, dbName, corporateName, cleanMobile));
    } catch (err) {
        console.error("Vendor Register Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.unregisteredLogin = async (req, res) => {
    try {
        const { mobile, password, otp, requireOtp, strictActiveOnly, websitePortal } = req.body; // username=own mobile, password=ref mobile
        if (!mobile || !password) return res.status(400).json({ success: false, message: "Mobile and reference number required" });

        const cleanMobile = String(mobile || "").replace(/\D/g, "").slice(-10);
        const cleanRef = String(password || "").replace(/\D/g, "").slice(-10);

        if (!/^[6-9]\d{9}$/.test(cleanMobile)) {
            return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number." });
        }

        // 1. Identify Database using reference number (Must be an active registered user of the corporate)
        const refUser = await userMaster.findOne({ 
            userMobile: cleanRef, 
            userActive: true 
        });

        if (!refUser || !refUser.accessCorporate?.[0]?.dbName) {
            return res.status(404).json({
                success: false,
                message: "Reference number must be an active registered staff member of the corporate."
            });
        }

        const dbConnector = require("../utils/dbConnector");
        const { getTenantModels } = require("../models/TenantModels");

        const clean10 = cleanMobile.slice(-10);
        const formats = [clean10, `0${clean10}`, `91${clean10}`, `+91${clean10}`];

        let role = "Client";
        let userData = { name: "Guest User", _id: cleanMobile, photo_url: "", ledgerId: null };
        let finalDbName = null;
        let matchedCorp = null;
        let foundActiveMatch = false;
        let foundInactiveReason = "";
        let hasPassword = false;

        // 🚀 Loop through all corporates linked to the reference user
        for (const corp of refUser.accessCorporate) {
            if (!corp.isActive) continue;

            const dbName = corp.dbName;
            const mobileRegex = new RegExp(cleanMobile.slice(-10).split('').join('\\D*') + '\\D*$');

            const tenantConnection = await dbConnector.getTenantConnection(dbName);
            const models = getTenantModels(tenantConnection);

            // 1. Search Active Staff / Employee
            const staff = await models.Employees.findOne({ mobile: mobileRegex }).select("+passwordHash").lean();
            if (staff) {
                if (staff.active === true) {
                    role = "Staff";
                    userData = { name: staff.name, _id: staff._id, photo_url: staff.photo_url, ledgerId: staff.ledgerId || null, locationId: staff.locationId || null };
                    hasPassword = Boolean(staff.passwordHash);
                    finalDbName = dbName;
                    matchedCorp = corp;
                    foundActiveMatch = true;
                    break;
                } else {
                    foundInactiveReason = "Employee account is inactive. Contact Admin.";
                }
            }

            // 2. Search Active Vendor (Parties type: Supplier)
            const vendor = await models.Parties.findOne({ mobile: mobileRegex, type: "Supplier" }).select("+passwordHash").lean();
            if (vendor) {
                if (vendor.active !== false) {
                    role = "Vendor";
                    userData = { name: vendor.name, _id: vendor._id, photo_url: "", ledgerId: vendor.ledgerId || null, email: vendor.email || "" };
                    hasPassword = Boolean(vendor.passwordHash);
                    finalDbName = dbName;
                    matchedCorp = corp;
                    foundActiveMatch = true;
                    break;
                } else {
                    foundInactiveReason = "Vendor account is inactive. Contact Admin.";
                }
            }

            // 3. Search Active Client (Parties type: Client)
            const client = await models.Parties.findOne({ mobile: mobileRegex, type: "Client" }).select("+passwordHash").lean();
            if (client) {
                if (client.active !== false) {
                    role = "Client";
                    userData = { name: client.name, _id: client._id, photo_url: "", ledgerId: client.ledgerId || null, email: client.email || "" };
                    hasPassword = Boolean(client.passwordHash);
                    finalDbName = dbName;
                    matchedCorp = corp;
                    foundActiveMatch = true;
                    break;
                } else {
                    foundInactiveReason = "Client account is inactive. Contact Admin.";
                }
            }

            // 4. Search Active Client (Leads)
            const lead = await models.Leads.findOne({ sender_mobile: { $in: formats } }).select("+passwordHash").lean();
            if (lead) {
                const isInactiveLead = ["lost", "rejected", "cancelled", "inactive", "closed"].includes(String(lead.status || "").toLowerCase());
                if (!isInactiveLead) {
                    role = "Client";
                    userData = { name: lead.sender_name, _id: lead._id, photo_url: "", ledgerId: lead.ledgerId || null, email: lead.email || "" };
                    hasPassword = Boolean(lead.passwordHash);
                    finalDbName = dbName;
                    matchedCorp = corp;
                    foundActiveMatch = true;
                    break;
                } else {
                    foundInactiveReason = "Client inquiry/account is inactive or closed.";
                }
            }
        }

        // Enforce active-only login when account is marked inactive OR when strictActiveOnly (website portal) is requested
        if (!foundActiveMatch && (foundInactiveReason || strictActiveOnly || websitePortal)) {
            return res.status(403).json({
                success: false,
                message: foundInactiveReason || "Active Employee, Vendor, or Client record not found. Only active logins are allowed."
            });
        }

        if (!finalDbName || !matchedCorp) {
            // Legacy APK fallback for unregistered guests (when strictActiveOnly is not requested)
            finalDbName = refUser.accessCorporate[0].dbName;
            matchedCorp = refUser.accessCorporate[0];
        }

        // WhatsApp OTP enforcement for Vendor & Client website logins (or whenever requireOtp is requested)
        const needsOtpCheck = Boolean(requireOtp) || (Boolean(websitePortal) && (role === "Vendor" || role === "Client"));
        if (needsOtpCheck) {
            if (!otp) {
                return res.status(403).json({
                    success: false,
                    otpRequired: true,
                    role,
                    message: `WhatsApp OTP verification is required for ${role} login.`
                });
            }
            const formattedOtpKey = `91${clean10}`;
            const record = otpStore[formattedOtpKey];
            if (!record || record.expiresAt < Date.now() || String(record.otp) !== String(otp).trim()) {
                return res.status(400).json({
                    success: false,
                    message: !record ? "Please request a WhatsApp OTP first." : (record.expiresAt < Date.now() ? "WhatsApp OTP expired. Please resend." : "Invalid WhatsApp OTP.")
                });
            }
            delete otpStore[formattedOtpKey];
        }

        // Generate an Authorized Token with the resolved role
        const token = jwt.sign({
            userId: String(userData._id),
            userRole: role,
            dbName: finalDbName,
            corporateId: finalDbName,
            locationId: userData.locationId || null,
            userDisplayName: userData.name,
            accessAllow: true,
            isGuest: true,
            isVendorPortal: role === "Vendor",
            ownMobile: cleanMobile,
            referenceMobile: cleanRef
        }, process.env.JWT_SECRET, { expiresIn: "90d" });

        return res.json({
            success: true,
            token,
            userSession: {
                token,
                userId: String(userData._id),
                userRole: role,
                dbName: finalDbName,
                corporateId: finalDbName,
                locationId: userData.locationId || null,
                corporateName: matchedCorp.corporateName || "",
                corporateTagName: matchedCorp.corporateTagName || "",
                userDisplayName: userData.name,
                name: userData.name,
                CorpProfileImage: matchedCorp.CorpProfileImage || "",
                userProfileImage: userData.photo_url || "",
                mobile: cleanMobile,
                ownMobile: cleanMobile,
                ledgerId: userData.ledgerId ? String(userData.ledgerId) : null,
                email: userData.email || "",
                referenceMobile: cleanRef, // 🚀 Added for "Call Supervisor" feature
                isGuest: true,
                isVendorPortal: role === "Vendor",
                otpVerified: needsOtpCheck,
                hasPassword,
                mustSetPassword: foundActiveMatch ? !hasPassword : false,
                accessAllow: true
            }
        });

    } catch (err) {
        console.error("Unregistered Login Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 🔐 setPortalPassword
 * Forces first-time Reference Mobile logins (Vendor, Client, Employee) to create/update their password.
 */
exports.setPortalPassword = async (req, res) => {
    try {
        const newPassword = String(req.body?.newPassword || req.body?.password || "");
        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters." });
        }
        const models = req.tenantModels;
        if (!models) {
            return res.status(400).json({ success: false, message: "Tenant context missing." });
        }

        const passwordHash = await bcrypt.hash(newPassword, 10);
        const role = String(req.user?.userRole || "").toLowerCase();
        const userId = req.user?.userId;
        const cleanMob = String(req.user?.ownMobile || req.body?.mobile || "").replace(/\D/g, "").slice(-10);
        const mobileRegex = cleanMob.length === 10 ? new RegExp(cleanMob.split("").join("\\D*") + "\\D*$") : null;
        let updatedDoc = null;

        if (role === "vendor" || role === "supplier") {
            const q = mongoose.Types.ObjectId.isValid(userId)
                ? { _id: userId, type: "Supplier", active: { $ne: false } }
                : (mobileRegex ? { mobile: mobileRegex, type: "Supplier", active: { $ne: false } } : null);
            if (q) updatedDoc = await models.Parties.findOneAndUpdate(q, { $set: { passwordHash } }, { new: true });
        } else if (role === "staff" || role === "employee") {
            const q = mongoose.Types.ObjectId.isValid(userId)
                ? { _id: userId, active: true }
                : (mobileRegex ? { mobile: mobileRegex, active: true } : null);
            if (q) updatedDoc = await models.Employees.findOneAndUpdate(q, { $set: { passwordHash } }, { new: true });
        } else if (role === "client") {
            const qParty = mongoose.Types.ObjectId.isValid(userId)
                ? { _id: userId, type: "Client", active: { $ne: false } }
                : (mobileRegex ? { mobile: mobileRegex, type: "Client", active: { $ne: false } } : null);
            if (qParty) updatedDoc = await models.Parties.findOneAndUpdate(qParty, { $set: { passwordHash } }, { new: true });
            if (!updatedDoc) {
                const qLead = mongoose.Types.ObjectId.isValid(userId)
                    ? { _id: userId }
                    : (mobileRegex ? { sender_mobile: mobileRegex } : null);
                if (qLead) updatedDoc = await models.Leads.findOneAndUpdate(qLead, { $set: { passwordHash } }, { new: true });
            }
        } else if (mongoose.Types.ObjectId.isValid(userId)) {
            await userMaster.findOneAndUpdate({ _id: userId, userActive: true }, { $set: { userPassword: passwordHash } });
            return res.json({ success: true, message: "Password updated successfully.", hasPassword: true, mustSetPassword: false });
        }

        if (!updatedDoc) {
            return res.status(404).json({ success: false, message: "Active account record not found to update password." });
        }

        return res.json({
            success: true,
            message: "Password saved successfully. You can now sign in with your password.",
            hasPassword: true,
            mustSetPassword: false
        });
    } catch (err) {
        console.error("setPortalPassword Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.resolveGuestRole = async (req, res) => {
    try {
        const { dbName, ownMobile } = req.user;
        if (!dbName || !ownMobile) return res.status(400).json({ success: false, message: "Invalid guest token context" });

        const { getTenantModels } = require("../models/TenantModels");
        const dbConnector = require("../utils/dbConnector");
        const conn = await dbConnector.getTenantConnection(dbName);
        const models = getTenantModels(conn);

        // 📱 Handle multiple mobile formats for robust matching
        const clean10 = ownMobile.slice(-10);
        const formats = [clean10, `0${clean10}`, `91${clean10}`, `+91${clean10}`];
        const query = { mobile: { $in: formats }, active: true };

        let role = null;
        let userData = null;

        // 1. Search Staff
        userData = await models.Employees.findOne(query).lean();
        if (userData) role = "Staff";

        // 2. Search Vendor
        if (!userData) {
            userData = await models.Parties.findOne({ ...query, type: "Supplier" }).lean();
            if (userData) role = "Vendor";
        }

        // 4. Search Client (Leads)
        if (!userData) {
            userData = await models.Leads.findOne({ sender_mobile: { $in: formats } }).lean();
            if (userData) {
                role = "Client";
                userData.name = userData.sender_name;
            }
        }

        if (!userData) {
            role = "Client";
            userData = { name: "Guest User", _id: clean10 };
        }

        return res.json({
            success: true,
            role,
            userDisplayName: userData.name,
            userId: String(userData._id),
            userProfileImage: userData.photo_url || userData.userProfileImage || ""
        });
    } catch (err) {
        console.error("Guest Resolution Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.getMe = async (req, res) => {
    try {
        const user = await userMaster.findById(req.user.userId).lean();
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }
        const list = user.accessCorporate || [];
        const currentDb = req.user.dbName || (list[0]?.dbName);
        const activeLink = list.find(l => 
            String(l.dbName || "").toLowerCase() === String(currentDb || "").toLowerCase()
        ) || list[0] || {};

        const corpId = String(activeLink._id || activeLink.corporateId || activeLink.dbName || "");
        return res.json({
            success: true,
            userSession: {
                userId: String(user._id),
                userRole: user.userRole,
                corporateId: corpId,
                corpAdminId: activeLink.corporateId || corpId,
                dbName: activeLink.dbName || "",
                corporateName: activeLink.corporateName || "",
                corporatePAN: activeLink.corporatePAN || "",
                corporateTagName: activeLink.corporateTagName || "",
                CorpProfileImage: activeLink.CorpProfileImage || "",
                locationId: activeLink.locationId || null,
                userDisplayName: user.userDisplayName,
                name: user.userDisplayName,
                userProfileImage: user.userProfileImage || "",
                mobile: user.userMobile,
                accessCorporate: list,
                accessAllow: true
            }
        });
    } catch (err) {
        console.error("getMe Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.switchCorporate = async (req, res) => {
    try {
        const target = String(req.body.corporateId || req.body.targetCorpId || req.body.dbName || "").trim();
        if (!target) {
            return res.status(400).json({ success: false, message: "Corporate ID or dbName required" });
        }

        const user = await userMaster.findById(req.user.userId);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const list = user.accessCorporate || [];
        const activeLink = list.find(l => 
            String(l._id) === target || 
            String(l.dbName || "").toLowerCase() === target.toLowerCase() ||
            String(l.corporatePAN || "").toUpperCase() === target.toUpperCase() ||
            String(l.corporateName || "").toLowerCase() === target.toLowerCase()
        );

        if (!activeLink) {
            console.log(`[Switch] Target ${target} not found in user access list. Available:`, list.map(l => l.dbName));
            return res.status(403).json({ success: false, message: "Target corporate not found or unauthorized" });
        }

        const corpId = String(activeLink._id || activeLink.corporateId || activeLink.dbName);
        const token = jwt.sign({
            userId: String(user._id),
            userRole: user.userRole,
            corporateId: corpId,
            dbName: activeLink.dbName,
            locationId: activeLink.locationId || null,
            corporateName: activeLink.corporateName || "",
            userEmail: user.userEmail || "",
            userDisplayName: user.userDisplayName || "",
            accessAllow: true
        }, process.env.JWT_SECRET, { expiresIn: "90d" });

        return res.json({
            success: true, 
            token, 
            userSession: {
                token,
                userId: String(user._id),
                userRole: user.userRole,
                corporateId: corpId,
                corpAdminId: activeLink.corporateId || corpId,
                dbName: activeLink.dbName,
                corporateName: activeLink.corporateName || "",
                corporatePAN: activeLink.corporatePAN || "",
                corporateTagName: activeLink.corporateTagName || "",
                CorpProfileImage: activeLink.CorpProfileImage || "",
                locationId: activeLink.locationId || null,
                userDisplayName: user.userDisplayName,
                name: user.userDisplayName,
                userProfileImage: user.userProfileImage || "",
                mobile: user.userMobile,
                accessCorporate: list,
                accessAllow: true
            }
        });
    } catch (err) {
        console.error("Switch Corporate Error:", err);
        return res.status(500).json({ success: false, message: "Internal Error" });
    }
};

exports.checkUnique = async (req, res) => {
    try {
        const { userMobile, userAadhar } = req.body;
        let exists = false;
        let userActive = false;
        let vendorRegistered = false;
        let vendorInDirectory = false;
        let portalAccountType = "none";
        let isActive = false;
        let hasPassword = false;
        let displayName = "";
        let userRole = "";
        let requiresWhatsappOtp = false;

        if (userMobile) {
            const clean = String(userMobile).replace(/\D/g, "").slice(-10);
            const uDoc = await userMaster.findOne({ userMobile: clean }).select("userActive userRole userDisplayName").lean();
            exists = Boolean(uDoc);
            userActive = Boolean(uDoc && uDoc.userActive);
            if (uDoc) {
                displayName = uDoc.userDisplayName || "";
                userRole = uDoc.userRole || "";
                isActive = Boolean(uDoc.userActive);
                hasPassword = true;
                portalAccountType = uDoc.userActive ? "registered" : "inactive";
            } else if (/^[6-9]\d{9}$/.test(clean)) {
                try {
                    const { models } = await resolveVendorTenantContext(req);
                    const mobileRegex = new RegExp(clean.split("").join("\\D*") + "\\D*$");
                    const formats = [clean, `0${clean}`, `91${clean}`, `+91${clean}`];

                    // 1. Check Employees
                    const emp = await models.Employees.findOne({ mobile: mobileRegex }).select("+passwordHash").lean();
                    if (emp) {
                        displayName = emp.name || "";
                        if (emp.active === true) {
                            portalAccountType = "employee";
                            userRole = "Staff";
                            isActive = true;
                            hasPassword = Boolean(emp.passwordHash);
                        } else {
                            portalAccountType = "inactive";
                            isActive = false;
                        }
                    }

                    // 2. Check Vendor (Parties Supplier)
                    if (portalAccountType === "none") {
                        const v = await models.Parties.findOne({ mobile: mobileRegex, type: "Supplier" })
                            .select("+passwordHash")
                            .lean();
                        if (v) {
                            displayName = v.name || "";
                            vendorInDirectory = v.active !== false;
                            vendorRegistered = Boolean(v.passwordHash) && v.active !== false;
                            if (v.active !== false) {
                                portalAccountType = "vendor";
                                userRole = "Vendor";
                                isActive = true;
                                hasPassword = Boolean(v.passwordHash);
                                requiresWhatsappOtp = true;
                            } else {
                                portalAccountType = "inactive";
                                isActive = false;
                            }
                        }
                    }

                    // 3. Check Client (Parties Client)
                    if (portalAccountType === "none") {
                        const c = await models.Parties.findOne({ mobile: mobileRegex, type: "Client" }).select("+passwordHash").lean();
                        if (c) {
                            displayName = c.name || "";
                            if (c.active !== false) {
                                portalAccountType = "client";
                                userRole = "Client";
                                isActive = true;
                                hasPassword = Boolean(c.passwordHash);
                                requiresWhatsappOtp = true;
                            } else {
                                portalAccountType = "inactive";
                                isActive = false;
                            }
                        }
                    }

                    // 4. Check Active Client Lead
                    if (portalAccountType === "none") {
                        const lead = await models.Leads.findOne({ sender_mobile: { $in: formats } }).select("+passwordHash").lean();
                        if (lead) {
                            displayName = lead.sender_name || "";
                            const isBad = ["lost", "rejected", "cancelled", "inactive", "closed"].includes(String(lead.status || "").toLowerCase());
                            if (!isBad) {
                                portalAccountType = "client";
                                userRole = "Client";
                                isActive = true;
                                hasPassword = Boolean(lead.passwordHash);
                                requiresWhatsappOtp = true;
                            } else {
                                portalAccountType = "inactive";
                                isActive = false;
                            }
                        }
                    }
                } catch (_) {}
            }
        } else if (userAadhar) {
            exists = Boolean(await userMaster.exists({ userAadhar }));
        }
        return res.json({
            exists: Boolean(exists),
            userActive,
            vendorRegistered,
            vendorInDirectory,
            portalAccountType,
            isActive,
            hasPassword,
            displayName,
            userRole,
            requiresWhatsappOtp
        });
    } catch (err) { return res.status(500).json({ error: err.message }); }
};

// Removed duplicate updateProfileImage

// Consolidating getProfileHistory into the unified export at the bottom of the file

exports.verifyIdentity = async (req, res) => {
    try {
        const { aadhaar, role, pan } = req.body;
        const user = await userMaster.findOne({ userAadhar: aadhaar, userActive: true });

        if (!user) return res.status(404).json({ success: false, message: "Identity not found. Please check Aadhaar." });

        // 1. Check Role Match
        // "User" is a catch-all for all types of users (including admins).
        // "CorpAdmin" is specific and requires PAN check.
        if (role === "CorpAdmin" && user.userRole !== "CorpAdmin") {
            return res.status(403).json({ success: false, message: "This account does not have Admin privileges." });
        }

        // 2. Check PAN Match for CorpAdmin
        if (role === "CorpAdmin" && pan) {
            const hasPan = (user.accessCorporate || []).some(c => c.corporatePAN === pan);
            if (!hasPan) {
                return res.status(403).json({ success: false, message: "Corporate PAN mismatch for this Admin identity." });
            }
        }

        const mobile = user.userMobile;
        const otp = generateOtp(6);
        const mobileData = formatMobile(mobile);
        const formatted = mobileData.with91;
        const cleanMobile = mobileData.plain;

        // 1. Try to fetch Tenant Config from MongoDB
        let config = null;
        let dbName = req.tenantDbName || req.user?.dbName || (user.accessCorporate?.[0]?.dbName);

        if (dbName) {
            try {
                const dbConnector = require("../utils/dbConnector");
                const { getTenantModels } = require("../models/TenantModels");
                const conn = await dbConnector.getTenantConnection(dbName);
                const { ProfileMaster } = getTenantModels(conn);
                const profile = await ProfileMaster.findOne({}).lean();
                config = profile?.apiUrls || null;
            } catch (terr) {
                console.error(`⚠️ Identity tenant config lookup failed for ${dbName}:`, terr.message);
            }
        }

        // 2. 🚀 GLOBAL FALLBACK: If no tenant config or inactive, use .env (Registration/Reset ONLY)
        if (!config || !config.whatsapp_meta?.isActive) {
            config = {
                whatsapp_meta: {
                    token: process.env.WHATSAPP_TOKEN,
                    phone_number_id: process.env.PHONE_NUMBER_ID,
                    url: process.env.WHATSAPP_URL || "https://graph.facebook.com/v25.0",
                    templates: [
                        { purpose: "register", template_id: process.env.WHATSAPP_REGISTER_TEMPLATE || process.env.MSG91_WHATSAPP_TEMPLATE_ID || "hipk_singup" },
                        { purpose: "reset", template_id: process.env.WHATSAPP_RESET_TEMPLATE || process.env.MSG91_WHATSAPP_TEMPLATE_ID || "hipk_singup" }
                    ],
                    isActive: !!process.env.WHATSAPP_TOKEN
                },
                msg91: {
                    authkey: process.env.MSG91_API_KEY,
                    sender_id: process.env.MSG91_SENDER_ID || "portakabin",
                    template_id: process.env.MSG91_TEMPLATE_ID,
                    isActive: !!process.env.MSG91_API_KEY
                }
            };
        }

        otpStore[formatted] = { otp, expiresAt: Date.now() + 5 * 60 * 1000, purpose: "reset" };

        const result = await sendOTPExternal(formatted, otp, "whatsapp", config, "register");
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.message || "Failed to send OTP" });
        }

        return res.json({
            success: true,
            message: `Identity Verified. ${result.message}`,
            tempMobile: mobile,
            toast: result.message
        });
    } catch (err) {
        console.error("🔴 Verify Identity Error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.resetPassword = async (req, res) => {
    try {
        const { aadhaar, newPassword } = req.body;
        const hash = await bcrypt.hash(newPassword, 10);
        const ok = await userMaster.findOneAndUpdate({ userAadhar: aadhaar, userActive: true }, { userPassword: hash });
        return ok ? res.json({ success: true }) : res.status(404).json({ success: false });
    } catch (err) {
        console.error("🔴 Reset Password Error:", err);
        return res.status(500).json({ success: false });
    }
};

/**
 * 🛠️ apiUrlsConfigureSave
 * Saves Integration URLs (SMS, Whatsapp) and Tenant Config (Mongo, Cloudinary)
 */
exports.apiUrlsConfigureSave = async (req, res) => {
    try {
        const { ProfileMaster } = req.tenantModels;
        if (!ProfileMaster) return res.status(400).json({ success: false, message: "Tenant models not initialized" });

        const { apiUrls } = req.body;
        await ProfileMaster.findOneAndUpdate({}, { $set: { apiUrls } }, { upsert: true, new: true });

        res.json({ success: true, message: "Configurations saved to tenant database" });
    } catch (err) {
        console.error("apiUrlsConfigureSave Error:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 🛠️ provisionTenant
 * Manually trigger the creation of a tenant database and user.
 * Restricted to CorpAdmin.
 */
exports.provisionTenant = async (req, res) => {
    try {
        const { userId, userRole } = req.user;
        const { corporateId } = req.body;

        if (userRole !== "CorpAdmin") {
            return res.status(403).json({ success: false, message: "Unauthorized. Role must be CorpAdmin." });
        }

        // 1. Fetch Admin from Main Database
        const admin = await userMaster.findById(userId);
        if (!admin) return res.status(404).json({ success: false, message: "Admin user not found" });

        // 2. Locate Corporate Slot
        const corporate = admin.accessCorporate.id(corporateId);
        if (!corporate) return res.status(404).json({ success: false, message: "Corporate slot not found" });

        // 3. Generate Credentials if missing
        let { dbName, dbPassword } = corporate.apiUrls?.tenantDb || {};

        if (!dbName || !dbPassword) {
            const pan = corporate.corporatePAN || "DEFAULT_PAN";
            const dob = admin.userDoB || new Date(); // Use admin DOB as fallback

            dbName = tenantSecurity.encodeDbName(pan);
            dbPassword = tenantSecurity.encodeDbPassword(pan, dob);

            if (!corporate.apiUrls) corporate.apiUrls = {};
            corporate.apiUrls.tenantDb = { dbName, dbPassword, dbHost: "" };
            await admin.save();
        }

        // 4. Trigger Provisioning

        const profileData = {
            corporateName: corporate.corporateName,
            corporatePAN: corporate.corporatePAN,
            corporateEmail: admin.userEmail,
            corporateActive: true
        };

        const result = await mongoProvisioner.provisionDatabase(dbName, profileData);

        res.json({
            success: true,
            message: "Infrastructure provisioned successfully",
            dbName: result.dbName
        });

    } catch (err) {
        console.error("Provision Tenant Error:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 📲 sendMessage
 * Generic endpoint to send SMS/WhatsApp using tenant configuration.
 */
exports.sendMessage = async (req, res) => {
    try {
        const { mobile, email, message, type = "whatsapp", templateId, placeholders, pdfUrl, subject } = req.body;
        const { ProfileMaster } = req.tenantModels;
        const profile = await ProfileMaster.findOne({}).lean();
        const config = profile?.apiUrls || null;

        let result;
        const finalMessage = pdfUrl ? `${message || 'Here is your document'}\n\n📄 View PDF: ${pdfUrl}` : message;

        if (type === "whatsapp") {
            const tid = templateId || config?.msg91?.whatsapp_template_id;
            const finalPlaceholders = pdfUrl
                ? { ...placeholders, pdf_url: pdfUrl }
                : (placeholders || { message: finalMessage });

            result = await messagingService.sendWhatsApp(mobile, tid, finalPlaceholders, config);
        } else if (type === "email") {
            if (!email) return res.status(400).json({ error: "Email address required for email type" });
            const emailBody = pdfUrl
                ? `${message || 'Please find the document attached or linked below.'}<br><br><a href="${pdfUrl}">View PDF Document</a>`
                : message;
            result = await emailService.sendEmail(email, subject || "Message from HIPK", emailBody, config);
        } else {
            result = await messagingService.sendSMS(mobile, finalMessage, config);
        }

        if (!result.success) return res.status(500).json({ error: result.message });
        return res.json({ success: true, message: result.message });
    } catch (err) {
        console.error("🔴 sendMessage Error:", err.message);
        return res.status(500).json({ error: err.message });
    }
};

/**
 * 🖼️ updateProfileImage
 * Uploads a profile image (User or Corporate) to Cloudinary.
 * No DB storage of the URL; we fetch directly from Cloudinary folders.
 */
exports.updateProfileImage = async (req, res) => {
    try {
        const { userId, fieldToUpdate, imageBase64 } = req.body;
        const dbName = req.tenantDbName || req.user?.dbName;
        const { userRole, userId: requesterId } = req.user;

        if (!imageBase64) return res.status(400).json({ success: false, message: "No image data provided" });
        if (!dbName) return res.status(400).json({ success: false, message: "Tenant context missing" });

        // 🛡️ PERMISSION CHECK
        if (fieldToUpdate === "userProfileImage") {
            if (requesterId.toString() !== userId?.toString()) {
                return res.status(403).json({ success: false, message: "You can only update your own profile image" });
            }
        } else if (fieldToUpdate === "CorpProfileImage" && userRole !== "CorpAdmin") {
            return res.status(403).json({ success: false, message: "Unauthorized: Only CorpAdmin can update corporate profile" });
        }

        let finalUrl = imageBase64;

        // If it's not an existing URL, we upload it
        if (!imageBase64.startsWith('http')) {
            const folder = fieldToUpdate === "userProfileImage" ? `user-profile/${userId}` : "corp-profile";
            const folderPath = `hipk/${dbName}/${folder}`;

            const { ProfileMaster } = req.tenantModels;
            const profile = await ProfileMaster.findOne({}).lean();
            const config = profile?.apiUrls?.cloudinary;

            const fileSource = imageBase64.startsWith('data:image') ? imageBase64 : `data:image/jpeg;base64,${imageBase64}`;
            const result = await externalService.uploadImage(fileSource, folderPath, config);
            finalUrl = result.secure_url || result.url;
        }

        // Save URL to MongoDB to persist choice natively
        if (fieldToUpdate === "userProfileImage") {
            await userMaster.findByIdAndUpdate(userId, { userProfileImage: finalUrl });
        } else if (fieldToUpdate === "CorpProfileImage") {
            await userMaster.updateMany(
                { "accessCorporate.dbName": dbName },
                { $set: { "accessCorporate.$[elem].CorpProfileImage": finalUrl } },
                { arrayFilters: [{ "elem.dbName": dbName }] }
            );
        }

        res.json({
            success: true,
            message: "Profile image updated successfully",
            url: finalUrl
        });

    } catch (err) {
        console.error("🔴 Update Profile Image Error:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 🗑️ deleteProfileImage
 * Deletes an image from Cloudinary
 */
exports.deleteProfileImage = async (req, res) => {
    try {
        const { publicId, url } = req.body;
        const dbName = req.tenantDbName || req.user?.dbName;
        if (!dbName) return res.status(400).json({ error: "Tenant context missing" });

        const { ProfileMaster } = req.tenantModels;
        const profile = await ProfileMaster.findOne({}).lean();
        const config = profile?.apiUrls?.cloudinary;

        let pid = publicId;
        if (!pid && url) {
            // Extract public_id from Cloudinary URL if not provided
            const parts = url.split('/');
            const filename = parts.pop();
            const folderPath = parts.slice(parts.indexOf('upload') + 2).join('/');
            pid = folderPath ? `${folderPath}/${filename.split('.')[0]}` : filename.split('.')[0];
        }

        if (!pid) return res.status(400).json({ error: "No public_id or url provided" });

        await externalService.deleteMedia(pid, config);
        res.json({ success: true, message: "Image deleted" });
    } catch (err) {
        console.error("🔴 Delete Profile Image Error:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 📂 getProfileHistory
 * Fetches the list of images from the user's specific profile folder.
 */
exports.getProfileHistory = async (req, res) => {
    try {
        const { type } = req.query;
        let { userId } = req.query;
        if (userId === "undefined" || !userId) {
            userId = req.user?.userId;
        }
        const dbName = req.tenantDbName || req.user?.dbName;

        if (!dbName) return res.status(400).json({ success: false, message: "Tenant context missing" });
        if (!userId && type === "user") return res.status(400).json({ success: false, message: "UserId required for user profile history" });

        // 🚀 FOLDER MAPPING FIX: Check both naming conventions
        const subFolder = type === "user" ? `user-profile/${userId}` : "corp-profile";
        const legacySubFolder = type === "user" ? `userProfile/${userId}` : "corporateProfile";
        
        const folderPath = `hipk/${dbName}/${subFolder}`;
        const legacyFolderPath = `hipk/${dbName}/${legacySubFolder}`;

        const { ProfileMaster } = req.tenantModels || {};
        let config = null;
        if (ProfileMaster) {
            const profile = await ProfileMaster.findOne({}).lean();
            config = profile?.apiUrls?.cloudinary || null;
        }

        console.log(`[getProfileHistory] Fetching for ${folderPath} and ${legacyFolderPath}...`);
        
        // Fetch from both folders and merge
        const [resources, legacyResources] = await Promise.all([
            externalService.fetchFolderMedia(folderPath, config).catch(() => []),
            externalService.fetchFolderMedia(legacyFolderPath, config).catch(() => [])
        ]);

        const mergedResources = [...resources, ...legacyResources].sort((a, b) => 
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );

        // Fetch actual active DB profile image
        let activeUrl = null;
        if (mongoose.Types.ObjectId.isValid(userId)) {
            const me = await userMaster.findById(userId).lean();
            if (me) {
                activeUrl = type === "user" 
                    ? me.userProfileImage 
                    : me.accessCorporate?.find(c => c.dbName === dbName)?.CorpProfileImage;
            }
        }

        res.json({ success: true, resources: mergedResources, activeUrl });

    } catch (err) {
        console.error("🔴 Profile History Error:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
};
