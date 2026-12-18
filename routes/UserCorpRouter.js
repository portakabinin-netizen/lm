/**
 * 🚀 UserCorpRouter.js
 * 
 * PURPOSE:
 * Centralized routing for corporate operational data (CorpDataMaster).
 * Consolidates Leads (CRM), Employees (HR), and Products (Catalog).
 */

const express = require("express");
const router = express.Router();
const multer = require("multer");
const auth = require("../middleware/authMiddleware");
const tenant = require("../middleware/tenantMiddleware");
const ctrl = require("../controller/UserCorpController");
const chatCtrl = require("../controller/chatController");
const financeCtrl = require("../controller/FinanceController");
const attendanceLockGuard = require("../middleware/attendanceLockGuard");
const productController = require("../controller/productController");

// Setup Multer for Bulk Uploads
const storage = multer.memoryStorage();
const upload = multer({ storage });

/**
 * 🌍 PUBLIC ROUTES
 */
router.post("/leads/public-inquiry", ctrl.manageLeads.webInquiry);
router.get("/catalog/public-rates", productController.getPublicCustomerCatalog);

/**
 * 🔒 PROTECTED ROUTES
 */
router.use(auth);
router.use(tenant); // ⬅️ Resolve tenant connection for all operational routes

// --- 🎯 LEADS (CRM) ---
router.get("/leads/list",       ctrl.manageLeads.list);
router.post("/leads/addMany",    ctrl.manageLeads.addMany);
router.get("/leads/search",     ctrl.manageLeads.searchByMobile);
router.get("/leads/analytics",  ctrl.manageLeads.analytics);
router.get("/leads/all/gallery", ctrl.manageLeads.getAllGallery);
router.get("/leads/project-active", ctrl.manageLeads.getProjectActive);
router.get("/leads/project-gallery", ctrl.manageLeads.getProjectGallery);
router.get("/leads/status/:status", ctrl.manageLeads.getLeadsByStatus);
router.get("/leads/:id",        ctrl.manageLeads.get);
router.post("/leads/create",    ctrl.manageLeads.create);
router.put("/leads/:id",        ctrl.manageLeads.update);
router.delete("/leads/:id",     ctrl.manageLeads.delete);
router.post("/leads/:id/activity", ctrl.manageLeads.addActivity);
router.post("/leads/:id/site-client-check", ctrl.manageLeads.addSiteClientCheck);
router.post("/leads/:id/site-visit", ctrl.manageLeads.logSiteVisit);
router.get("/leads/export/excel",  ctrl.manageLeads.download);
router.post("/email/readInbox",    ctrl.manageLeads.readInbox);
// ── Site Shift Configuration (CRUD per lead) ──
router.get("/leads/:id/shifts",    ctrl.manageLeads.getSiteShifts);
router.put("/leads/:id/shifts",    ctrl.manageLeads.updateSiteShifts);

// --- 📦 CATALOG (Inventory) ---
router.get("/catalog/template",  ctrl.manageCatalog.generateTemplate);
router.post("/catalog/bulk",     upload.single("file"), ctrl.manageCatalog.uploadBulk);
router.get("/catalog/products",  ctrl.manageProducts.list);
router.post("/catalog/products", ctrl.manageProducts.create);
router.put("/catalog/products/:id", ctrl.manageProducts.update);
router.delete("/catalog/products/:id", ctrl.manageProducts.delete);

// --- 👷 HR (Employees & Attendance) ---
router.get("/hr/employees",      ctrl.manageEmployees.list);
router.get("/hr/employees/:id",  ctrl.manageEmployees.get);
router.post("/hr/employees",     ctrl.manageEmployees.create);
router.put("/hr/employees/:id",  ctrl.manageEmployees.update);
router.delete("/hr/employees/:id", ctrl.manageEmployees.delete);
router.get("/hr/attendance",     ctrl.manageEmployees.listAttendance);
router.get("/hr/attendance/available-months", ctrl.manageEmployees.getAvailableMonths);
router.get("/hr/attendance-dashboard", ctrl.manageEmployees.getAttendanceDashboard);
router.get("/hr/attendance/bulk-template", ctrl.manageEmployees.generateAttendanceTemplate);
router.post("/hr/attendance/bulk-upload", upload.single("file"), ctrl.manageEmployees.bulkImportAttendance);
router.get("/hr/attendance/active", ctrl.manageEmployees.getActiveAttendance);
router.get("/hr/attendance/active-staff", ctrl.manageEmployees.listActiveStaff);
router.get("/hr/attendance/roster-suggestion", ctrl.manageEmployees.getRosterSuggestion); // Phase 2c
router.post("/hr/attendance/toggle", attendanceLockGuard, ctrl.manageEmployees.toggleAttendance);
router.post("/hr/attendance/permission-request", ctrl.manageEmployees.requestAttendancePermission);
router.post("/hr/attendance/permission-response", ctrl.manageEmployees.respondAttendancePermission);
router.post("/hr/attendance/emergency-end-employee", ctrl.manageEmployees.emergencyEndEmployee); // individual emergency off
router.post("/hr/attendance/continue-shift",         ctrl.manageEmployees.continueShift);         // double shift continuation
router.post("/hr/broadcast",                         ctrl.manageEmployees.sendBroadcast);

router.post("/hr/attendance/clean-reconcile", ctrl.manageEmployees.cleanReconcileAttendance);
router.post("/hr/attendance/heal-geo",        ctrl.manageEmployees.healGeoAttendance);
router.post("/hr/attendance/lock-batch", ctrl.manageEmployees.lockBatchAttendance);
router.post("/hr/attendance/unlock-batch", ctrl.manageEmployees.unlockBatchAttendance);
router.post("/hr/attendance/relock-batch", ctrl.manageEmployees.relockBatchAttendance);
router.post("/hr/attendance/backup-and-purge", ctrl.manageEmployees.backupAndPurgeAttendance);
router.get("/hr/attendance/backup-logs", ctrl.manageEmployees.getBackupLogs);
router.get("/hr/attendance/download-backup/:backupId", ctrl.manageEmployees.downloadBackupArchive);
router.post("/hr/attendance/cover-shift-leave", ctrl.manageEmployees.coverShiftForLeave);
router.post("/hr/site-roster-holidays/cover", ctrl.manageEmployees.coverShiftForLeave);
router.get("/hr/available-workers", ctrl.manageEmployees.getAvailableWorkers);

router.post("/hr/attendance",    attendanceLockGuard, ctrl.manageEmployees.markAttendance);
router.put("/hr/attendance/:id/compact-gps", attendanceLockGuard, ctrl.manageEmployees.updateCompactGps);
router.put("/hr/attendance/:id", attendanceLockGuard, ctrl.manageEmployees.updateAttendance);
router.delete("/hr/attendance/:id", attendanceLockGuard, ctrl.manageEmployees.deleteAttendance);
router.get("/hr/rate-lookup",   ctrl.manageEmployees.getRateLookup);

// --- 🏖️ SITE ROSTER, REST DAYS & HOLIDAYS ---
router.get("/hr/site-roster-holidays", ctrl.manageEmployees.listSiteRosterHolidays);
router.post("/hr/site-roster-holidays", ctrl.manageEmployees.saveSiteRosterHoliday);
router.post("/hr/site-roster-holidays/setup-weekly-rest", ctrl.manageEmployees.setupSiteWeeklyRest);
router.post("/hr/site-roster-holidays/sync-from-yesterday", ctrl.manageEmployees.syncRosterFromYesterdayDuties);
router.post("/hr/site-roster-holidays/generate-year", ctrl.manageEmployees.generateYearHolidays);
router.put("/hr/site-roster-holidays/corporate-roster", ctrl.manageEmployees.saveCorporateRoster);
router.delete("/hr/site-roster-holidays/:id", ctrl.manageEmployees.deleteSiteRosterHoliday);
router.post("/hr/site-roster-holidays/batch-delete", ctrl.manageEmployees.batchDeleteSiteRosterHolidays);

// --- ⚖️ WORKER PENALTIES & DEDUCTIONS ---
router.get("/hr/worker-penalties", ctrl.manageEmployees.listWorkerPenalties);
router.post("/hr/worker-penalties", ctrl.manageEmployees.saveWorkerPenalty);
router.put("/hr/worker-penalties/:id", ctrl.manageEmployees.saveWorkerPenalty);
router.delete("/hr/worker-penalties/:id", ctrl.manageEmployees.deleteWorkerPenalty);

// --- 🏖️ WORKER & STAFF LEAVE MANAGEMENT (Tenant RequestMaster) ---
router.post("/hr/leave/apply", ctrl.manageEmployees.applyLeave);
router.get("/hr/leave/list", ctrl.manageEmployees.listLeaves);
router.put("/hr/leave/review/:id", ctrl.manageEmployees.reviewLeave);
router.delete("/hr/leave/cancel/:id", ctrl.manageEmployees.cancelLeave);
router.get("/hr/worker-dues-summary", ctrl.manageEmployees.getWorkerDuesSummary);
router.get("/hr/worker-current-site", ctrl.manageEmployees.getWorkerCurrentMonthSite);


// --- 👥 PARTIES (Clients & Suppliers) ---
router.get("/parties/clients",   ctrl.manageClients.list);
router.post("/parties/clients",  ctrl.manageClients.create);
router.put("/parties/clients/:id", ctrl.manageClients.update);
router.delete("/parties/clients/:id", ctrl.manageClients.delete);

router.get("/parties/suppliers", ctrl.manageSuppliers.list);
router.post("/parties/suppliers", ctrl.manageSuppliers.create);
router.put("/parties/suppliers/:id", ctrl.manageSuppliers.update);
router.delete("/parties/suppliers/:id", ctrl.manageSuppliers.delete);

// --- 👤 STAFF (Users) ---
router.get("/staff",             ctrl.manageStaff.list);
router.post("/staff",            ctrl.manageStaff.create);
router.put("/staff/:id",         ctrl.manageStaff.update);
router.delete("/staff/:id",      ctrl.manageStaff.delete);

// --- 💬 CHAT ---
router.post("/chat/send", chatCtrl.sendMessage);
router.get("/chat/messages", chatCtrl.getMessages);
router.put("/chat/seen", chatCtrl.markAsSeen);

// --- 🏢 CORPORATE PROFILE ---
router.get("/profile",           ctrl.manageProfile.get);
router.put("/profile",           ctrl.manageProfile.update);

// --- 📊 FINANCE SERVICE ADAPTERS (for frontend LedgerDetailModal / ledger.ts) ---
router.get("/finance/ledgers", financeCtrl.getLedgerTransactions);
router.put("/finance/ledgers/:id", financeCtrl.manageLedgers.update);

module.exports = router;
