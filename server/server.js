require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || 'https://arhealthcare.onrender.com';

app.use(express.json({ limit: '40mb' }));
app.use(cors());

const connectionString = process.env.DATABASE_URL || '';
let pool = null;

if (connectionString) {
    try {
        pool = new Pool({
            connectionString,
            ssl: connectionString.includes('localhost') || connectionString.includes('127.0.0.1')
                ? false
                : { rejectUnauthorized: false }
        });
        pool.connect()
            .then(() => { console.log('PostgreSQL connected.'); })
            .catch((err) => { console.error('PG connection warning:', err.message); });
    } catch (e) {
        console.error('PG init error:', e.message);
    }
}

const DATA_FILE = path.join(__dirname, 'arhims-store.json');
const BACKUP_FILE = path.join(__dirname, 'arhims-backup.json');
const ACTIVE_SESSIONS = new Map();

function r2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function todayISO() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function nowTimeHM() {
    return new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
}

function nowIST() {
    return new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' });
}

function distanceMeters(lat1, lon1, lat2, lon2) {
    const toRad = (v) => (Number(v) * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(Number(lat2) - Number(lat1));
    const dLon = toRad(Number(lon2) - Number(lon1));
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
}

const DEFAULT_INSTITUTE = {
    name: 'AR HIMS & HEALTHCARE',
    logoDataUrl: '',
    orgType: 'Hospital / Medical College / Pharmacy',
    tagline: 'Enterprise Hospital, Clinical, Pharmacy, BME & HR Suite',
    address: 'Badahara Rani, Maharajganj, Uttar Pradesh',
    gstin: '',
    drugLicense: '',
    regNo: '',
    phone: '',
    email: '',
    placeOfSupply: 'Uttar Pradesh (09)',
    geoFenceEnabled: false,
    geoLat: '',
    geoLng: '',
    geoRadiusMeters: 100
};

let instituteInfo = Object.assign({}, DEFAULT_INSTITUTE);
let serialCounters = { date: '', uhid: 1, appt: 1, bill: 1, ipd: 1, phSale: 1, phPo: 1, phPur: 1, lab: 1, rad: 1, emp: 1 };

function syncDateCounters() {
    const d = todayISO().split('-');
    const code = `${d[2]}${d[1]}${d[0].slice(-2)}`;
    if (serialCounters.date !== code) {
        serialCounters = { date: code, uhid: 1, appt: 1, bill: 1, ipd: 1, phSale: 1, phPo: 1, phPur: 1, lab: 1, rad: 1, emp: serialCounters.emp || 1 };
    }
    return code;
}

function nextSerial(key, prefix) {
    const code = syncDateCounters();
    const num = serialCounters[key] || 1;
    serialCounters[key] = num + 1;
    return `${prefix}${code}-${String(num).padStart(3, '0')}`;
}

function recalcBill(raw) {
    const items = (Array.isArray(raw.items) ? raw.items : []).map((it) => {
        const cancelled = Boolean(it.cancelled);
        const qty = Math.max(0, Number(it.qty || 0));
        const rate = r2(it.rate || 0);
        const discPct = r2(it.discPct || 0);
        const gstPct = r2(it.gstPct || 0);
        const gross = cancelled ? 0 : r2(qty * rate);
        const discAmt = cancelled ? 0 : r2((gross * discPct) / 100);
        const taxable = cancelled ? 0 : r2(Math.max(0, gross - discAmt));
        const gstAmt = cancelled ? 0 : r2((taxable * gstPct) / 100);
        const lineTotal = cancelled ? 0 : r2(taxable + gstAmt);
        return {
            id: it.id || `ITM-${Math.random().toString(36).slice(2, 7)}`,
            module: it.module || 'HOSPITAL',
            name: String(it.name || 'Service').trim(),
            qty,
            rate,
            discPct,
            discAmt,
            taxable,
            gstPct,
            gstAmt,
            lineTotal,
            cancelled
        };
    });

    const totalGross = r2(items.reduce((s, x) => s + (x.cancelled ? 0 : x.qty * x.rate), 0));
    const totalDisc = r2(items.reduce((s, x) => s + x.discAmt, 0));
    const totalTaxable = r2(items.reduce((s, x) => s + x.taxable, 0));
    const totalGst = r2(items.reduce((s, x) => s + x.gstAmt, 0));
    const adjustAmount = r2(raw.adjustAmount || 0);
    const refundAmount = r2(raw.refundAmount || 0);
    const netFee = r2(Math.max(0, totalTaxable + totalGst + adjustAmount - refundAmount));
    const paidAmount = r2(Math.max(0, Number(raw.paidAmount !== undefined ? raw.paidAmount : netFee)));
    const dueAmount = r2(Math.max(0, netFee - paidAmount));

    return { items, totalGross, totalDisc, totalTaxable, totalGst, adjustAmount, refundAmount, netFee, paidAmount, dueAmount };
}

const SEED_USERS = [
    { id: 'USR-1', name: 'Aarif Rabbani', username: 'Aarif', password: '786', role: 'Super Admin', permissions: ['all', 'edit'], status: 'Active' },
    { id: 'USR-2', name: 'Admin User', username: 'admin', password: '123', role: 'Admin', permissions: ['all', 'edit'], status: 'Active' },
    { id: 'USR-3', name: 'Staff User', username: 'staff', password: '123', role: 'Staff', permissions: ['dashboard', 'patients', 'ipd', 'billing', 'pharmacy', 'lab', 'radiology', 'bme', 'hr', 'financials'], status: 'Active' }
];

function createMasterCatalog() {
    return {
        doctors: [],
        wards: [],
        medicineCatalog: [],
        labParameters: [],
        employees: []
    };
}

function createZeroData() {
    return {
        users: SEED_USERS.map((u) => Object.assign({}, u)),
        doctors: [],
        wards: [],
        medicineCatalog: [],
        labParameters: [],
        patients: [],
        appointments: [],
        ipdAdmissions: [],
        bills: [],
        pharmacyStock: [],
        pharmacyPOs: [],
        pharmacyPurchases: [],
        pharmacySales: [],
        pharmacyReturns: [],
        pharmacyAudits: [],
        laboratory: [],
        radiology: [],
        bmePortable: [],
        employees: [],
        attendance: [],
        roster: [],
        salaries: [],
        financialEntries: [],
        auditLogs: []
    };
}

let erpData = createZeroData();

function writeLocalBackup(serialized) {
    try {
        fs.writeFileSync(DATA_FILE, serialized, 'utf8');
        fs.writeFileSync(BACKUP_FILE, serialized, 'utf8');
    } catch (e) {
        console.error('Local backup warning:', e.message);
    }
}

async function saveStore() {
    const snap = { instituteInfo, serialCounters, erpData };
    const serialized = JSON.stringify(snap, null, 2);
    writeLocalBackup(serialized);
    if (pool) {
        try {
            await pool.query(
                'INSERT INTO arhims_state (id, payload, updated_at) VALUES (1, $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET payload = $1::jsonb, updated_at = NOW()',
                [serialized]
            );
        } catch (e) {
            console.error('PostgreSQL save warning:', e.message);
        }
    }
}

function hydrateFromPayload(p) {
    if (!p) return;
    if (p.instituteInfo) instituteInfo = Object.assign({}, DEFAULT_INSTITUTE, p.instituteInfo);
    if (p.serialCounters) serialCounters = Object.assign(serialCounters, p.serialCounters);
    if (p.erpData) {
        const fresh = createZeroData();
        erpData = Object.assign({}, fresh, p.erpData);
        if (!Array.isArray(erpData.users) || !erpData.users.length) {
            erpData.users = SEED_USERS.map((u) => Object.assign({}, u));
        }
    }
}

async function loadStore() {
    let loaded = false;
    if (pool) {
        try {
            await pool.query(
                'CREATE TABLE IF NOT EXISTS arhims_state (id INT PRIMARY KEY, payload JSONB NOT NULL, updated_at TIMESTAMP DEFAULT NOW())'
            );
            const r = await pool.query('SELECT payload FROM arhims_state WHERE id = 1');
            if (r.rows[0] && r.rows[0].payload) {
                hydrateFromPayload(r.rows[0].payload);
                loaded = true;
            }
        } catch (e) {
            console.error('PostgreSQL load warning:', e.message);
        }
    }

    if (!loaded) {
        for (const candidate of [DATA_FILE, BACKUP_FILE]) {
            if (fs.existsSync(candidate)) {
                try {
                    const p = JSON.parse(fs.readFileSync(candidate, 'utf8'));
                    hydrateFromPayload(p);
                    loaded = true;
                    break;
                } catch (e) {
                    console.error('File read warning:', candidate, e.message);
                }
            }
        }
    }

    await saveStore();
}

function getUser(username) {
    const u = String(username || '').trim().toLowerCase();
    return (erpData.users || []).find((x) => String(x.username || '').trim().toLowerCase() === u);
}

function canEdit(username) {
    const u = getUser(username);
    if (!u) return false;
    const role = String(u.role || '').toLowerCase();
    const perms = Array.isArray(u.permissions) ? u.permissions.map((p) => String(p).toLowerCase()) : [];
    return role === 'super admin' || role === 'admin' || perms.includes('all') || perms.includes('edit');
}

function logAction(user, moduleName, action) {
    erpData.auditLogs.unshift({
        time: nowIST(),
        date: todayISO(),
        user: user || 'System',
        module: moduleName || 'HIMS',
        action
    });
    if (erpData.auditLogs.length > 1200) erpData.auditLogs.length = 1200;
}

function sanitizeUser(u) {
    return {
        id: u.id,
        name: u.name,
        username: u.username,
        role: u.role,
        permissions: u.permissions || [],
        status: u.status || 'Active'
    };
}

function sanitizeEmployee(e) {
    return Object.assign({}, e, { portalPassword: e.portalPassword ? '***' : '' });
}

// ==================== API ROUTES ====================

app.get('/api/bootstrap', (req, res) => {
    const bills = erpData.bills || [];
    const phSales = erpData.pharmacySales || [];
    const phReturns = erpData.pharmacyReturns || [];
    const fin = erpData.financialEntries || [];

    const hospSales = r2(bills.reduce((s, b) => s + Number(b.netFee || 0), 0));
    const hospPaid = r2(bills.reduce((s, b) => s + Number(b.paidAmount || 0), 0));
    const hospDue = r2(bills.reduce((s, b) => s + Number(b.dueAmount || 0), 0));
    const hospRefund = r2(bills.reduce((s, b) => s + Number(b.refundAmount || 0), 0));

    const phSaleAmt = r2(phSales.reduce((s, x) => s + Number(x.netAmount || 0), 0));
    const phPaidAmt = r2(phSales.reduce((s, x) => s + Number(x.paidAmount || 0), 0));
    const phDueAmt = r2(phSales.reduce((s, x) => s + Number(x.dueAmount || 0), 0));
    const phRetAmt = r2(phReturns.reduce((s, x) => s + Number(x.returnAmount || 0), 0));

    const finIncome = r2(fin.filter((x) => x.type === 'Income').reduce((s, x) => s + Number(x.amount || 0), 0));
    const finExpense = r2(fin.filter((x) => x.type === 'Expense').reduce((s, x) => s + Number(x.amount || 0), 0));
    const salaryPaid = r2((erpData.salaries || []).reduce((s, x) => s + Number(x.netSalary || 0), 0));

    const totalSales = r2(hospSales + phSaleAmt);
    const totalPaid = r2(hospPaid + phPaidAmt);
    const totalDue = r2(hospDue + phDueAmt);
    const totalRefund = r2(hospRefund + phRetAmt);
    const admittedList = (erpData.ipdAdmissions || []).filter((a) => a.status !== 'Discharged');

    const safeStore = Object.assign({}, erpData, {
        users: (erpData.users || []).map(sanitizeUser),
        employees: (erpData.employees || []).map(sanitizeEmployee)
    });

    res.json({
        success: true,
        appName: 'AR HIMS',
        dbMode: pool ? 'PostgreSQL + Local Backup' : 'Local Store + Backup',
        institute: instituteInfo,
        stats: {
            totalSales,
            totalPaid,
            totalDue,
            totalRefund,
            hospSales,
            phSaleAmt,
            phRetAmt,
            finIncome,
            finExpense,
            salaryPaid,
            patientsCount: (erpData.patients || []).length,
            apptCount: (erpData.appointments || []).length,
            admittedCount: admittedList.length,
            labCount: (erpData.laboratory || []).length,
            radCount: (erpData.radiology || []).length,
            bmeCount: (erpData.bmePortable || []).length,
            empCount: (erpData.employees || []).length
        },
        erpData: safeStore
    });
});

// Resets operational transactions to 0 while keeping Master Setup & Users safe
app.post('/api/reset-zero', async (req, res) => {
    if (!canEdit(req.body && req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Permission denied.' });
    }
    const keepUsers = (Array.isArray(erpData.users) && erpData.users.length)
        ? erpData.users.map((u) => Object.assign({}, u))
        : SEED_USERS.map((u) => Object.assign({}, u));
    const keepInst = Object.assign({}, instituteInfo);
    const keepDoctors = (erpData.doctors || []).slice();
    const keepWards = (erpData.wards || []).slice();
    const keepMeds = (erpData.medicineCatalog || []).slice();
    const keepLabParams = (erpData.labParameters || []).slice();
    const keepEmps = (erpData.employees || []).slice();

    erpData = createZeroData();
    erpData.users = keepUsers;
    erpData.doctors = keepDoctors;
    erpData.wards = keepWards;
    erpData.medicineCatalog = keepMeds;
    erpData.labParameters = keepLabParams;
    erpData.employees = keepEmps;
    instituteInfo = keepInst;

    serialCounters = { date: '', uhid: 1, appt: 1, bill: 1, ipd: 1, phSale: 1, phPo: 1, phPur: 1, lab: 1, rad: 1, emp: keepEmps.length + 1 };
    logAction(req.body.actor, 'System', 'Reset operational transactions to 0 (Master catalog preserved)');
    await saveStore();
    res.json({ success: true });
});

app.post('/api/login', async (req, res) => {
    try {
        const u = String((req.body && req.body.username) || '').trim();
        const p = String((req.body && req.body.password) || '');
        if (!u || !p) return res.status(400).json({ success: false, message: 'Username and password required.' });

        if (!Array.isArray(erpData.users) || erpData.users.length === 0) {
            erpData.users = SEED_USERS.map((item) => Object.assign({}, item));
        }

        let user = erpData.users.find((x) =>
            String(x.username || '').trim().toLowerCase() === u.toLowerCase() &&
            String(x.password || '') === p
        );

        if (!user) {
            const seedHit = SEED_USERS.find((s) =>
                String(s.username || '').trim().toLowerCase() === u.toLowerCase() &&
                String(s.password || '') === p
            );
            if (seedHit) {
                const existing = erpData.users.find((x) =>
                    String(x.username || '').trim().toLowerCase() === String(seedHit.username).toLowerCase()
                );
                if (existing) {
                    existing.password = seedHit.password;
                    existing.role = seedHit.role;
                    existing.permissions = seedHit.permissions.slice();
                    existing.status = 'Active';
                    user = existing;
                } else {
                    user = Object.assign({}, seedHit);
                    erpData.users.unshift(user);
                }
            }
        }

        if (!user) return res.status(401).json({ success: false, message: 'Invalid Username or Password.' });
        if (String(user.status || 'Active').toLowerCase() === 'deactivated') {
            return res.status(403).json({ success: false, message: 'Account deactivated.' });
        }

        const token = crypto.randomBytes(24).toString('hex');
        ACTIVE_SESSIONS.set(token, { username: user.username, createdAt: Date.now() });
        logAction(user.username, 'Auth', 'Logged in');
        await saveStore();
        return res.json({ success: true, token, user: sanitizeUser(user) });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// Employee Self-Attendance Punch with Geo-Fence + Photo + Password Check
app.post('/api/hr/self-punch', async (req, res) => {
    const b = req.body || {};
    const empId = String(b.empId || '').trim();
    const pass = String(b.password || '');
    const punchType = b.punchType === 'OUT' ? 'OUT' : 'IN';
    if (!empId || !pass) {
        return res.status(400).json({ success: false, message: 'Employee ID and Password required.' });
    }

    const emp = (erpData.employees || []).find(
        (e) => String(e.empId || '').trim().toLowerCase() === empId.toLowerCase()
    );
    if (!emp) return res.status(404).json({ success: false, message: 'Employee ID not found.' });
    if (!emp.portalPassword || String(emp.portalPassword) !== pass) {
        return res.status(401).json({ success: false, message: 'Invalid Employee Portal Password.' });
    }

    let distMeters = null;
    if (instituteInfo.geoFenceEnabled) {
        const targetLat = Number(instituteInfo.geoLat);
        const targetLng = Number(instituteInfo.geoLng);
        const maxRad = Math.max(10, Number(instituteInfo.geoRadiusMeters || 100));
        if (Number.isFinite(targetLat) && Number.isFinite(targetLng)) {
            if (b.lat === undefined || b.lng === undefined || b.lat === null || b.lng === '') {
                return res.status(400).json({ success: false, message: 'Location permission required for Geo-Fence attendance.' });
            }
            distMeters = distanceMeters(targetLat, targetLng, Number(b.lat), Number(b.lng));
            if (distMeters > maxRad) {
                return res.status(403).json({
                    success: false,
                    message: `Outside allowed area! Current distance: ${distMeters}m (Allowed limit: ${maxRad}m).`
                });
            }
        }
    }

    const dateStr = todayISO();
    const timeStr = nowTimeHM();
    let att = (erpData.attendance || []).find(
        (x) => String(x.empId).toLowerCase() === emp.empId.toLowerCase() && x.date === dateStr
    );

    const photoVal = b.photoDataUrl ? String(b.photoDataUrl) : '';

    if (!att) {
        att = {
            attId: `ATT-${Date.now().toString().slice(-5)}`,
            date: dateStr,
            empId: emp.empId,
            empName: emp.name,
            designation: emp.designation || '',
            status: 'Present',
            inTime: punchType === 'IN' ? timeStr : '',
            outTime: punchType === 'OUT' ? timeStr : '',
            photoIn: punchType === 'IN' ? photoVal : '',
            photoOut: punchType === 'OUT' ? photoVal : '',
            distanceMeters: distMeters,
            source: 'Self Punch'
        };
        erpData.attendance.unshift(att);
    } else {
        if (punchType === 'IN') {
            att.inTime = timeStr;
            if (photoVal) att.photoIn = photoVal;
        }
        if (punchType === 'OUT') {
            att.outTime = timeStr;
            if (photoVal) att.photoOut = photoVal;
        }
        if (distMeters !== null) att.distanceMeters = distMeters;
        att.status = 'Present';
        att.source = 'Self Punch';
    }

    const geoNote = distMeters !== null ? ` [${distMeters}m]` : '';
    logAction(`${emp.name} (${emp.empId})`, 'Self Attendance', `Punch ${punchType} at ${timeStr} on ${dateStr}${geoNote}`);
    await saveStore();
    res.json({ success: true, punchType, time: timeStr, distanceMeters: distMeters, attendance: att });
});

// Staff Self Password Change / Save
app.post('/api/hr/self-password', async (req, res) => {
    const b = req.body || {};
    const empId = String(b.empId || '').trim();
    const oldPass = String(b.oldPassword || '');
    const newPass = String(b.newPassword || '').trim();
    if (!empId || !oldPass || newPass.length < 3) {
        return res.status(400).json({ success: false, message: 'Emp ID, current password & new password (min 3 chars) required.' });
    }
    const emp = (erpData.employees || []).find(
        (e) => String(e.empId || '').trim().toLowerCase() === empId.toLowerCase()
    );
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found.' });
    if (!emp.portalPassword || String(emp.portalPassword) !== oldPass) {
        return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
    }
    emp.portalPassword = newPass;
    logAction(`${emp.name} (${emp.empId})`, 'Self Security', 'Updated own portal password');
    await saveStore();
    res.json({ success: true, message: 'Portal password updated successfully.' });
});

// Institute / Logo / Geo-Fence Setup
app.post('/api/institute/save', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Permission denied.' });
    const b = req.body || {};
    instituteInfo = Object.assign({}, instituteInfo, {
        name: String(b.name || instituteInfo.name).trim(),
        logoDataUrl: b.logoDataUrl !== undefined ? String(b.logoDataUrl) : instituteInfo.logoDataUrl,
        orgType: String(b.orgType || instituteInfo.orgType).trim(),
        tagline: String(b.tagline || '').trim(),
        address: String(b.address || '').trim(),
        gstin: String(b.gstin || '').trim(),
        drugLicense: String(b.drugLicense || '').trim(),
        regNo: String(b.regNo || '').trim(),
        phone: String(b.phone || '').trim(),
        email: String(b.email || '').trim(),
        placeOfSupply: String(b.placeOfSupply || 'Uttar Pradesh (09)').trim(),
        geoFenceEnabled: Boolean(b.geoFenceEnabled),
        geoLat: b.geoLat !== undefined ? String(b.geoLat).trim() : instituteInfo.geoLat,
        geoLng: b.geoLng !== undefined ? String(b.geoLng).trim() : instituteInfo.geoLng,
        geoRadiusMeters: Math.max(10, Number(b.geoRadiusMeters || 100))
    });
    logAction(b.actor, 'Institute Setup', `Saved profile, logo & geo-fence (${instituteInfo.geoRadiusMeters}m)`);
    await saveStore();
    res.json({ success: true, institute: instituteInfo });
});

// Medicine Master Catalog (Persistent Set / Save)
app.post('/api/pharmacy/catalog/save', async (req, res) => {
    const b = req.body || {};
    const name = String(b.medicineName || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Medicine name required.' });
    const med = {
        medId: b.medId || `MED-${Date.now().toString().slice(-5)}`,
        medicineName: name,
        batch: String(b.batch || 'BATCH-1').trim(),
        expiry: String(b.expiry || '').trim(),
        costPrice: r2(b.costPrice || 0),
        mrp: r2(b.mrp || 0),
        saleRate: r2(b.saleRate || b.mrp || 0),
        gstPct: r2(b.gstPct || 0)
    };
    const idx = (erpData.medicineCatalog || []).findIndex(
        (x) => x.medicineName.toLowerCase() === med.medicineName.toLowerCase()
    );
    if (idx >= 0) erpData.medicineCatalog[idx] = med;
    else erpData.medicineCatalog.unshift(med);

    const st = (erpData.pharmacyStock || []).find(
        (s) => s.medicineName.toLowerCase() === med.medicineName.toLowerCase() && s.batch.toLowerCase() === med.batch.toLowerCase()
    );
    if (st) {
        st.costPrice = med.costPrice;
        st.mrp = med.mrp;
        st.saleRate = med.saleRate;
        if (med.expiry) st.expiry = med.expiry;
    }

    logAction(b.actor, 'Medicine Master', `Saved ${med.medicineName} (MRP ₹${med.mrp})`);
    await saveStore();
    res.json({ success: true, medicine: med });
});

// Lab Parameter Master (Persistent Set / Save)
app.post('/api/lab/parameter/save', async (req, res) => {
    const b = req.body || {};
    const testName = String(b.testName || '').trim();
    if (!testName) return res.status(400).json({ success: false, message: 'Test / Parameter name required.' });
    const param = {
        paramId: b.paramId || `PRM-${Date.now().toString().slice(-4)}`,
        testName,
        unit: String(b.unit || '').trim(),
        refRange: String(b.refRange || '').trim()
    };
    const idx = (erpData.labParameters || []).findIndex(
        (x) => x.testName.toLowerCase() === param.testName.toLowerCase()
    );
    if (idx >= 0) erpData.labParameters[idx] = param;
    else erpData.labParameters.unshift(param);

    logAction(b.actor, 'Lab Parameter Master', `Saved parameter ${param.testName} (${param.unit}, ${param.refRange})`);
    await saveStore();
    res.json({ success: true, parameter: param });
});

// Doctors & Wards
app.post('/api/doctors/save', async (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ success: false, message: 'Doctor name required.' });
    const doc = {
        docId: b.docId || `DR-${Date.now().toString().slice(-4)}`,
        name: String(b.name).trim(),
        qualification: String(b.qualification || '').trim(),
        department: String(b.department || '').trim(),
        regNo: String(b.regNo || '').trim(),
        fee: r2(b.fee || 0),
        phone: String(b.phone || '').trim()
    };
    const idx = (erpData.doctors || []).findIndex((x) => x.docId === doc.docId);
    if (idx >= 0) erpData.doctors[idx] = doc;
    else erpData.doctors.unshift(doc);
    logAction(b.actor, 'Doctors', `Saved ${doc.name}`);
    await saveStore();
    res.json({ success: true, doctor: doc });
});

app.post('/api/wards/save', async (req, res) => {
    const b = req.body || {};
    if (!b.wardName) return res.status(400).json({ success: false, message: 'Ward name required.' });
    const ward = {
        wardName: String(b.wardName).trim(),
        totalBeds: Math.max(0, Number(b.totalBeds || 0)),
        occupiedBeds: Math.max(0, Number(b.occupiedBeds || 0)),
        dailyCharge: r2(b.dailyCharge || 0)
    };
    const idx = (erpData.wards || []).findIndex((x) => x.wardName.toLowerCase() === ward.wardName.toLowerCase());
    if (idx >= 0) {
        ward.occupiedBeds = erpData.wards[idx].occupiedBeds;
        erpData.wards[idx] = ward;
    } else {
        erpData.wards.push(ward);
    }
    logAction(b.actor, 'Wards', `Saved ward ${ward.wardName}`);
    await saveStore();
    res.json({ success: true, ward });
});

// Patients & Appointments
app.post('/api/patients/save', async (req, res) => {
    const b = req.body || {};
    if (!b.name || !/^\d{10}$/.test(String(b.contact || '').trim())) {
        return res.status(400).json({ success: false, message: 'Patient name and 10-digit mobile required.' });
    }
    const existing = b.uhid ? (erpData.patients || []).find((x) => x.uhid === b.uhid) : null;
    if (existing && !canEdit(b.actor)) return res.status(403).json({ success: false, message: 'Edit permission required.' });
    const uhid = existing ? existing.uhid : nextSerial('uhid', 'AR');
    const patient = {
        uhid,
        name: String(b.name).trim(),
        guardian: String(b.guardian || '').trim(),
        age: Math.max(0, Number(b.age || 0)),
        gender: b.gender || 'Male',
        contact: String(b.contact).trim(),
        address: String(b.address || '').trim(),
        doctor: String(b.doctor || '').trim(),
        department: String(b.department || '').trim(),
        diagnosis: String(b.diagnosis || '').trim(),
        rxText: String(b.rxText || '').trim(),
        date: existing ? existing.date : (b.date || todayISO()),
        dateTime: existing ? existing.dateTime : nowIST(),
        updatedAt: nowIST()
    };
    if (existing) Object.assign(existing, patient);
    else erpData.patients.unshift(patient);
    logAction(b.actor, 'Patients', `${existing ? 'Edited' : 'Registered'} ${patient.name} (${uhid})`);
    await saveStore();
    res.json({ success: true, patient });
});

app.post('/api/appointments/save', async (req, res) => {
    const b = req.body || {};
    if (!b.patientName || !b.doctor) return res.status(400).json({ success: false, message: 'Patient name and Doctor required.' });
    const appt = {
        apptId: b.apptId || nextSerial('appt', 'APT'),
        date: b.date || todayISO(),
        timeSlot: b.timeSlot || '',
        uhid: b.uhid || '-',
        patientName: String(b.patientName).trim(),
        contact: String(b.contact || '').trim(),
        doctor: String(b.doctor).trim(),
        department: String(b.department || '').trim(),
        fee: r2(b.fee || 0),
        status: b.status || 'Scheduled'
    };
    const idx = (erpData.appointments || []).findIndex((x) => x.apptId === appt.apptId);
    if (idx >= 0) erpData.appointments[idx] = appt;
    else erpData.appointments.unshift(appt);
    logAction(b.actor, 'Appointments', `Saved ${appt.apptId} for ${appt.patientName}`);
    await saveStore();
    res.json({ success: true, appointment: appt });
});

// IPD
app.post('/api/ipd/admit', async (req, res) => {
    const b = req.body || {};
    if (!b.patientName || !b.ward) return res.status(400).json({ success: false, message: 'Patient name and ward required.' });
    const adm = {
        ipdNo: nextSerial('ipd', 'IPD'),
        uhid: b.uhid || '-',
        patientName: String(b.patientName).trim(),
        ward: String(b.ward).trim(),
        bedNo: String(b.bedNo || '').trim(),
        doctor: String(b.doctor || '').trim(),
        admitDate: b.admitDate || todayISO(),
        dischargeDate: '',
        status: 'Admitted',
        services: Array.isArray(b.services) ? b.services : []
    };
    erpData.ipdAdmissions.unshift(adm);
    const w = (erpData.wards || []).find((x) => x.wardName.toLowerCase() === adm.ward.toLowerCase());
    if (w) w.occupiedBeds = Number(w.occupiedBeds || 0) + 1;
    logAction(b.actor, 'IPD', `Admitted ${adm.patientName} (${adm.ipdNo})`);
    await saveStore();
    res.json({ success: true, admission: adm });
});

app.post('/api/ipd/discharge', async (req, res) => {
    const adm = (erpData.ipdAdmissions || []).find((x) => x.ipdNo === req.body.ipdNo);
    if (!adm) return res.status(404).json({ success: false, message: 'IPD record not found.' });
    const items = (adm.services || []).map((s) => ({
        id: s.id,
        module: 'IPD',
        name: s.name,
        qty: s.qty,
        rate: s.rate,
        discPct: 0,
        gstPct: 0,
        cancelled: false
    }));
    const calc = recalcBill({
        items,
        adjustAmount: req.body.adjustAmount || 0,
        refundAmount: req.body.refundAmount || 0,
        paidAmount: req.body.paidAmount
    });
    const finalBill = Object.assign({
        billNo: nextSerial('bill', 'BL'),
        billType: 'IPD Final',
        ipdNo: adm.ipdNo,
        date: todayISO(),
        dateTime: nowIST(),
        uhid: adm.uhid,
        patientName: adm.patientName,
        doctor: adm.doctor,
        payType: req.body.payType || 'Cash',
        createdBy: req.body.actor || 'Staff',
        editHistory: []
    }, calc);
    erpData.bills.unshift(finalBill);

    if (adm.status === 'Admitted') {
        const w = (erpData.wards || []).find((x) => x.wardName.toLowerCase() === adm.ward.toLowerCase());
        if (w) w.occupiedBeds = Math.max(0, Number(w.occupiedBeds || 0) - 1);
    }
    adm.status = 'Discharged';
    adm.dischargeDate = todayISO();
    adm.finalBillNo = finalBill.billNo;

    logAction(req.body.actor, 'IPD Discharge', `Discharged ${adm.patientName} (${adm.ipdNo})`);
    await saveStore();
    res.json({ success: true, bill: finalBill, admission: adm });
});

// Billing
app.post('/api/bills/create', async (req, res) => {
    const b = req.body || {};
    if (!b.patientName) return res.status(400).json({ success: false, message: 'Patient name required.' });
    const calc = recalcBill(b);
    const bill = Object.assign({
        billNo: nextSerial('bill', 'BL'),
        billType: b.billType || 'Hospital',
        date: b.date || todayISO(),
        dateTime: nowIST(),
        uhid: b.uhid || '-',
        patientName: String(b.patientName).trim(),
        doctor: String(b.doctor || '').trim(),
        payType: b.payType || 'Cash',
        createdBy: b.actor || 'Staff',
        editHistory: []
    }, calc);
    erpData.bills.unshift(bill);

    (bill.items || []).forEach((it) => {
        if (it.cancelled) return;
        if (it.module === 'LAB') {
            const prm = (erpData.labParameters || []).find((p) => p.testName.toLowerCase() === it.name.toLowerCase());
            erpData.laboratory.unshift({
                testId: nextSerial('lab', 'LAB'),
                billNo: bill.billNo,
                date: bill.date,
                uhid: bill.uhid,
                patientName: bill.patientName,
                testName: it.name,
                resultValue: '',
                unit: prm ? prm.unit : '',
                refRange: prm ? prm.refRange : '',
                doctorName: bill.doctor,
                verified: false,
                status: 'Pending',
                remarks: ''
            });
        } else if (it.module === 'RADIOLOGY') {
            erpData.radiology.unshift({
                radId: nextSerial('rad', 'RAD'),
                billNo: bill.billNo,
                date: bill.date,
                uhid: bill.uhid,
                patientName: bill.patientName,
                modality: 'X-Ray / USG',
                testName: it.name,
                doctorName: bill.doctor,
                verified: false,
                status: 'Pending',
                findings: '',
                impression: ''
            });
        }
    });

    logAction(b.actor, 'Billing', `Created bill ${bill.billNo}`);
    await saveStore();
    res.json({ success: true, bill });
});

app.post('/api/bills/edit', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Edit permission required.' });
    const idx = (erpData.bills || []).findIndex((x) => x.billNo === req.body.billNo);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Bill not found.' });
    const oldBill = erpData.bills[idx];
    const calc = recalcBill({
        items: req.body.items || oldBill.items,
        adjustAmount: req.body.adjustAmount !== undefined ? req.body.adjustAmount : oldBill.adjustAmount,
        refundAmount: req.body.refundAmount !== undefined ? req.body.refundAmount : oldBill.refundAmount,
        paidAmount: req.body.paidAmount !== undefined ? req.body.paidAmount : oldBill.paidAmount
    });
    erpData.bills[idx] = Object.assign({}, oldBill, {
        patientName: req.body.patientName || oldBill.patientName,
        doctor: req.body.doctor !== undefined ? req.body.doctor : oldBill.doctor,
        payType: req.body.payType || oldBill.payType
    }, calc);
    logAction(req.body.actor, 'Billing Edit', `Edited bill ${oldBill.billNo}`);
    await saveStore();
    res.json({ success: true, bill: erpData.bills[idx] });
});

app.post('/api/bills/delete', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Edit permission required.' });
    const idx = (erpData.bills || []).findIndex((x) => x.billNo === req.body.billNo);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Bill not found.' });
    const removed = erpData.bills.splice(idx, 1)[0];
    logAction(req.body.actor, 'Billing Delete', `Deleted bill ${removed.billNo}`);
    await saveStore();
    res.json({ success: true });
});

// Pharmacy PO, Purchase, MRP, Sale, Return, Audit
app.post('/api/pharmacy/po/save', async (req, res) => {
    const b = req.body || {};
    if (!b.supplier || !b.medicineName) return res.status(400).json({ success: false, message: 'Supplier and Medicine required.' });
    const po = {
        poNo: b.poNo || nextSerial('phPo', 'PO'),
        date: b.date || todayISO(),
        supplier: String(b.supplier).trim(),
        medicineName: String(b.medicineName).trim(),
        qty: Math.max(0, Number(b.qty || 0)),
        estRate: r2(b.estRate || 0),
        estTotal: r2(Number(b.qty || 0) * Number(b.estRate || 0)),
        status: b.status || 'Ordered',
        by: b.actor || 'Staff'
    };
    erpData.pharmacyPOs.unshift(po);
    logAction(b.actor, 'Pharmacy PO', `Created ${po.poNo} for ${po.medicineName}`);
    await saveStore();
    res.json({ success: true, po });
});

app.post('/api/pharmacy/purchase/save', async (req, res) => {
    const b = req.body || {};
    if (!b.medicineName || !b.batch) return res.status(400).json({ success: false, message: 'Medicine name and Batch required.' });
    const qty = Math.max(0, Number(b.qty || 0));
    const costPrice = r2(b.costPrice || 0);
    const mrp = r2(b.mrp || 0);
    const saleRate = r2(b.saleRate || mrp);
    const pur = {
        purId: nextSerial('phPur', 'PUR'),
        date: b.date || todayISO(),
        supplier: String(b.supplier || '').trim(),
        invoiceNo: String(b.invoiceNo || '').trim(),
        medicineName: String(b.medicineName).trim(),
        batch: String(b.batch).trim(),
        expiry: String(b.expiry || '').trim(),
        qty,
        costPrice,
        mrp,
        saleRate,
        totalCost: r2(qty * costPrice),
        by: b.actor || 'Staff'
    };
    erpData.pharmacyPurchases.unshift(pur);

    const st = (erpData.pharmacyStock || []).find(
        (s) => s.medicineName.toLowerCase() === pur.medicineName.toLowerCase() && s.batch.toLowerCase() === pur.batch.toLowerCase()
    );
    if (st) {
        st.qty = Number(st.qty || 0) + qty;
        st.costPrice = costPrice;
        st.mrp = mrp;
        st.saleRate = saleRate;
        if (pur.expiry) st.expiry = pur.expiry;
    } else {
        erpData.pharmacyStock.unshift({
            stockId: `STK-${Date.now().toString().slice(-5)}`,
            medicineName: pur.medicineName,
            batch: pur.batch,
            expiry: pur.expiry,
            qty,
            costPrice,
            mrp,
            saleRate
        });
    }

    const catIdx = (erpData.medicineCatalog || []).findIndex(
        (c) => c.medicineName.toLowerCase() === pur.medicineName.toLowerCase()
    );
    const catObj = {
        medId: catIdx >= 0 ? erpData.medicineCatalog[catIdx].medId : `MED-${Date.now().toString().slice(-5)}`,
        medicineName: pur.medicineName,
        batch: pur.batch,
        expiry: pur.expiry,
        costPrice,
        mrp,
        saleRate,
        gstPct: catIdx >= 0 ? (erpData.medicineCatalog[catIdx].gstPct || 0) : 0
    };
    if (catIdx >= 0) erpData.medicineCatalog[catIdx] = catObj;
    else erpData.medicineCatalog.unshift(catObj);

    logAction(b.actor, 'Pharmacy Purchase', `Purchased ${pur.medicineName} (${pur.batch}) x${qty}`);
    await saveStore();
    res.json({ success: true, purchase: pur });
});

app.post('/api/pharmacy/stock/mrp-update', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Edit permission required.' });
    const st = (erpData.pharmacyStock || []).find((x) => x.stockId === req.body.stockId);
    if (!st) return res.status(404).json({ success: false, message: 'Stock batch not found.' });
    if (req.body.mrp !== undefined) st.mrp = r2(req.body.mrp);
    if (req.body.saleRate !== undefined) st.saleRate = r2(req.body.saleRate);
    if (req.body.costPrice !== undefined) st.costPrice = r2(req.body.costPrice);
    if (req.body.qty !== undefined) st.qty = Math.max(0, Number(req.body.qty));

    const cat = (erpData.medicineCatalog || []).find((c) => c.medicineName.toLowerCase() === st.medicineName.toLowerCase());
    if (cat) {
        cat.mrp = st.mrp;
        cat.saleRate = st.saleRate;
        cat.costPrice = st.costPrice;
    }

    logAction(req.body.actor, 'MRP / Rate Change', `Updated ${st.medicineName} (${st.batch}) MRP:${st.mrp}`);
    await saveStore();
    res.json({ success: true, stock: st });
});

app.post('/api/pharmacy/sale/create', async (req, res) => {
    const b = req.body || {};
    const medName = String(b.medicineName || '').trim();
    const batch = String(b.batch || '').trim();
    if (!medName || !batch) return res.status(400).json({ success: false, message: 'Medicine name and Batch required.' });
    const invoiceNo = String(b.invoiceNo || nextSerial('phSale', 'PH')).trim();
    const qty = Math.max(0, Number(b.qty || 0));
    const rate = r2(b.rate || 0);
    const mrp = r2(b.mrp !== undefined ? b.mrp : rate);
    const costPrice = r2(b.costPrice || 0);
    const discPct = r2(b.discPct || 0);
    const gstPct = r2(b.gstPct || 0);

    const gross = r2(qty * rate);
    const discAmt = r2((gross * discPct) / 100);
    const taxable = r2(Math.max(0, gross - discAmt));
    const gstAmt = r2((taxable * gstPct) / 100);
    const netAmount = r2(taxable + gstAmt);
    const paidAmount = r2(Math.max(0, Number(b.paidAmount !== undefined ? b.paidAmount : netAmount)));
    const dueAmount = r2(Math.max(0, netAmount - paidAmount));

    const existingIdx = (erpData.pharmacySales || []).findIndex(
        (x) => String(x.invoiceNo) === invoiceNo && String(x.batch).toLowerCase() === batch.toLowerCase()
    );
    const prevQty = existingIdx >= 0 ? Number(erpData.pharmacySales[existingIdx].qty || 0) : 0;

    const row = {
        saleId: existingIdx >= 0 ? erpData.pharmacySales[existingIdx].saleId : `PHS-${Date.now().toString().slice(-5)}`,
        invoiceNo,
        date: todayISO(),
        dateTime: nowIST(),
        uhid: String(b.uhid || '-').trim(),
        patientName: String(b.patientName || '').trim(),
        medicineName: medName,
        batch,
        qty,
        returnedQty: existingIdx >= 0 ? Number(erpData.pharmacySales[existingIdx].returnedQty || 0) : 0,
        rate,
        mrp,
        costPrice,
        discPct,
        gstPct,
        netAmount,
        paidAmount,
        dueAmount,
        payMode: b.payMode || 'Cash',
        createdBy: b.actor || 'Staff'
    };

    if (existingIdx >= 0) erpData.pharmacySales[existingIdx] = row;
    else erpData.pharmacySales.unshift(row);

    const st = (erpData.pharmacyStock || []).find(
        (s) => s.medicineName.toLowerCase() === medName.toLowerCase() && s.batch.toLowerCase() === batch.toLowerCase()
    );
    if (st) st.qty = Math.max(0, Number(st.qty || 0) - (qty - prevQty));

    logAction(b.actor, 'Pharmacy Sale', `Saved ${invoiceNo} Batch ${batch}`);
    await saveStore();
    res.json({ success: true, sale: row });
});

app.post('/api/pharmacy/return/create', async (req, res) => {
    const b = req.body || {};
    const inv = String(b.invoiceNo || '').trim();
    const batch = String(b.batch || '').trim();
    const retQty = Math.max(0, Number(b.returnQty || 0));
    if (!inv || !batch || retQty <= 0) {
        return res.status(400).json({ success: false, message: 'Invoice No, Batch and Return Qty > 0 required.' });
    }
    const saleRow = (erpData.pharmacySales || []).find(
        (x) => String(x.invoiceNo).toLowerCase() === inv.toLowerCase() && String(x.batch).toLowerCase() === batch.toLowerCase()
    );
    if (!saleRow) return res.status(404).json({ success: false, message: 'Invoice + Batch not found.' });
    const maxRet = Math.max(0, Number(saleRow.qty || 0) - Number(saleRow.returnedQty || 0));
    if (retQty > maxRet) return res.status(400).json({ success: false, message: `Max returnable qty is ${maxRet}.` });

    saleRow.returnedQty = Number(saleRow.returnedQty || 0) + retQty;
    const unitNet = saleRow.qty > 0 ? (saleRow.netAmount / saleRow.qty) : saleRow.rate;
    const returnAmount = r2(unitNet * retQty);

    const retRec = {
        returnId: `PHR-${Date.now().toString().slice(-5)}`,
        invoiceNo: saleRow.invoiceNo,
        batch: saleRow.batch,
        medicineName: saleRow.medicineName,
        returnQty: retQty,
        returnAmount,
        refundMode: b.refundMode || 'Cash',
        date: todayISO(),
        dateTime: nowIST(),
        by: b.actor || 'Staff'
    };
    erpData.pharmacyReturns.unshift(retRec);

    const st = (erpData.pharmacyStock || []).find(
        (s) => s.medicineName.toLowerCase() === saleRow.medicineName.toLowerCase() && s.batch.toLowerCase() === saleRow.batch.toLowerCase()
    );
    if (st) st.qty = Number(st.qty || 0) + retQty;

    logAction(b.actor, 'Pharmacy Return', `Returned ${retQty} of ${saleRow.medicineName} (${saleRow.invoiceNo})`);
    await saveStore();
    res.json({ success: true, returnRecord: retRec });
});

app.post('/api/pharmacy/audit/save', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Edit permission required.' });
    const b = req.body || {};
    const sysQty = Number(b.systemQty || 0);
    const physQty = Number(b.physicalQty || 0);
    const rate = r2(b.rate || 0);
    const diffQty = physQty - sysQty;
    const valueDiff = r2(diffQty * rate);
    const rec = {
        auditId: `AUD-${Date.now().toString().slice(-4)}`,
        date: b.date || todayISO(),
        itemName: String(b.itemName || '').trim(),
        batch: String(b.batch || '-').trim(),
        systemQty: sysQty,
        physicalQty: physQty,
        diffQty,
        rate,
        valueDiff,
        status: diffQty === 0 ? 'Matched' : 'Adjusted',
        updatedBy: req.body.actor
    };
    erpData.pharmacyAudits.unshift(rec);
    if (b.syncStock) {
        const st = (erpData.pharmacyStock || []).find(
            (s) => s.medicineName.toLowerCase() === rec.itemName.toLowerCase() && s.batch.toLowerCase() === rec.batch.toLowerCase()
        );
        if (st) st.qty = physQty;
    }
    logAction(req.body.actor, 'Pharmacy Audit', `Audited ${rec.itemName} (${rec.batch}) diff ${diffQty}`);
    await saveStore();
    res.json({ success: true, audit: rec });
});

// Lab & Radiology
app.post('/api/lab/save', async (req, res) => {
    const b = req.body || {};
    const existing = b.testId ? (erpData.laboratory || []).find((x) => x.testId === b.testId) : null;
    const testName = String(b.testName || (existing ? existing.testName : '')).trim();
    const prm = (erpData.labParameters || []).find((p) => p.testName.toLowerCase() === testName.toLowerCase());
    const row = {
        testId: existing ? existing.testId : nextSerial('lab', 'LAB'),
        billNo: b.billNo || (existing ? existing.billNo : '-'),
        date: b.date || (existing ? existing.date : todayISO()),
        uhid: b.uhid || (existing ? existing.uhid : '-'),
        patientName: String(b.patientName || (existing ? existing.patientName : '')).trim(),
        testName,
        resultValue: String(b.resultValue !== undefined ? b.resultValue : (existing ? existing.resultValue : '')).trim(),
        unit: String(b.unit !== undefined && b.unit !== '' ? b.unit : (existing && existing.unit ? existing.unit : (prm ? prm.unit : ''))).trim(),
        refRange: String(b.refRange !== undefined && b.refRange !== '' ? b.refRange : (existing && existing.refRange ? existing.refRange : (prm ? prm.refRange : ''))).trim(),
        doctorName: String(b.doctorName || (existing ? existing.doctorName : '')).trim(),
        verified: Boolean(b.verified),
        status: b.verified ? 'Verified' : (b.resultValue ? 'Reported' : 'Pending'),
        remarks: String(b.remarks || '').trim()
    };
    if (existing) Object.assign(existing, row);
    else erpData.laboratory.unshift(row);
    logAction(b.actor, 'Laboratory', `Saved Lab ${row.testId}`);
    await saveStore();
    res.json({ success: true, report: row });
});

app.post('/api/radiology/save', async (req, res) => {
    const b = req.body || {};
    const existing = b.radId ? (erpData.radiology || []).find((x) => x.radId === b.radId) : null;
    const row = {
        radId: existing ? existing.radId : nextSerial('rad', 'RAD'),
        billNo: b.billNo || (existing ? existing.billNo : '-'),
        date: b.date || (existing ? existing.date : todayISO()),
        uhid: b.uhid || (existing ? existing.uhid : '-'),
        patientName: String(b.patientName || (existing ? existing.patientName : '')).trim(),
        modality: String(b.modality || (existing ? existing.modality : 'X-Ray')).trim(),
        testName: String(b.testName || (existing ? existing.testName : '')).trim(),
        doctorName: String(b.doctorName || (existing ? existing.doctorName : '')).trim(),
        verified: Boolean(b.verified),
        status: b.verified ? 'Verified' : (b.findings || b.impression ? 'Reported' : 'Pending'),
        findings: String(b.findings || '').trim(),
        impression: String(b.impression || '').trim()
    };
    if (existing) Object.assign(existing, row);
    else erpData.radiology.unshift(row);
    logAction(b.actor, 'Radiology', `Saved Radiology ${row.radId}`);
    await saveStore();
    res.json({ success: true, report: row });
});

// BME Portable
app.post('/api/bme/save', async (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ success: false, message: 'Equipment name required.' });
    const existing = b.bmeId ? (erpData.bmePortable || []).find((x) => x.bmeId === b.bmeId) : null;
    const rec = {
        bmeId: existing ? existing.bmeId : `BME-${Date.now().toString().slice(-4)}`,
        name: String(b.name).trim(),
        serialNo: String(b.serialNo || '').trim(),
        manufacturer: String(b.manufacturer || '').trim(),
        location: String(b.location || '').trim(),
        status: b.status || 'Operational',
        calDueDate: b.calDueDate || '',
        batteryOk: b.batteryOk || 'Yes',
        notes: String(b.notes || '').trim(),
        updatedAt: nowIST()
    };
    if (existing) Object.assign(existing, rec);
    else erpData.bmePortable.unshift(rec);
    logAction(b.actor, 'BME Portable', `${existing ? 'Updated' : 'Saved'} ${rec.bmeId} (${rec.name})`);
    await saveStore();
    res.json({ success: true, bme: rec });
});

// HR: Employee Master, Attendance, Roster & Salary
app.post('/api/hr/employee/save', async (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ success: false, message: 'Employee name required.' });
    const existing = b.empId ? (erpData.employees || []).find((x) => x.empId === b.empId) : null;
    if (existing && !canEdit(b.actor)) return res.status(403).json({ success: false, message: 'Edit permission required.' });

    const emp = {
        empId: existing ? existing.empId : nextSerial('emp', 'EMP'),
        name: String(b.name).trim(),
        designation: String(b.designation || '').trim(),
        department: String(b.department || '').trim(),
        phone: String(b.phone || '').trim(),
        joinDate: existing ? existing.joinDate : (b.joinDate || todayISO()),
        basicSalary: r2(b.basicSalary !== undefined ? b.basicSalary : (existing ? existing.basicSalary : 0)),
        allowance: r2(b.allowance !== undefined ? b.allowance : (existing ? existing.allowance : 0)),
        bankAccount: String(b.bankAccount !== undefined ? b.bankAccount : (existing ? existing.bankAccount : '')).trim(),
        portalPassword: b.portalPassword ? String(b.portalPassword) : (existing ? (existing.portalPassword || '1234') : '1234'),
        status: b.status || (existing ? existing.status : 'Active')
    };

    if (existing) Object.assign(existing, emp);
    else erpData.employees.unshift(emp);

    logAction(b.actor, 'HR Employee', `${existing ? 'Updated' : 'Created'} ${emp.empId} (${emp.name}) - ${emp.designation}, Basic ₹${emp.basicSalary}`);
    await saveStore();
    res.json({ success: true, employee: sanitizeEmployee(emp) });
});

app.post('/api/hr/attendance/save', async (req, res) => {
    const b = req.body || {};
    if (!b.empId || !b.empName) return res.status(400).json({ success: false, message: 'Employee required.' });
    const att = {
        attId: `ATT-${Date.now().toString().slice(-5)}`,
        date: b.date || todayISO(),
        empId: String(b.empId).trim(),
        empName: String(b.empName).trim(),
        status: b.status || 'Present',
        inTime: b.inTime || '',
        outTime: b.outTime || '',
        source: 'HR Desk'
    };
    const idx = (erpData.attendance || []).findIndex((x) => x.empId === att.empId && x.date === att.date);
    if (idx >= 0) erpData.attendance[idx] = Object.assign({}, erpData.attendance[idx], att);
    else erpData.attendance.unshift(att);
    logAction(b.actor, 'HR Attendance', `${att.empName} - ${att.status} (${att.date})`);
    await saveStore();
    res.json({ success: true, attendance: att });
});

app.post('/api/hr/roster/save', async (req, res) => {
    const b = req.body || {};
    if (!b.empName) return res.status(400).json({ success: false, message: 'Employee required.' });
    const ros = {
        rosId: `ROS-${Date.now().toString().slice(-5)}`,
        date: b.date || todayISO(),
        empId: String(b.empId || '').trim(),
        empName: String(b.empName).trim(),
        shift: b.shift || 'Morning (08:00 - 16:00)',
        dutyArea: String(b.dutyArea || '').trim()
    };
    erpData.roster.unshift(ros);
    logAction(b.actor, 'HR Roster', `Assigned ${ros.empName} to ${ros.shift}`);
    await saveStore();
    res.json({ success: true, roster: ros });
});

app.post('/api/hr/salary/save', async (req, res) => {
    const b = req.body || {};
    if (!b.empName) return res.status(400).json({ success: false, message: 'Employee required.' });
    const basic = r2(b.basicSalary || 0);
    const allowance = r2(b.allowance || 0);
    const deduction = r2(b.deduction || 0);
    const workingDays = Math.max(0, Number(b.workingDays || 0));
    const presentDays = Math.max(0, Number(b.presentDays || 0));
    const ratio = workingDays > 0 ? Math.min(1, presentDays / workingDays) : 1;
    const grossEarned = r2((basic + allowance) * ratio);
    const netSalary = r2(Math.max(0, grossEarned - deduction));
    const sal = {
        salId: `SAL-${Date.now().toString().slice(-5)}`,
        month: b.month || todayISO().slice(0, 7),
        empId: String(b.empId || '').trim(),
        empName: String(b.empName).trim(),
        workingDays,
        presentDays,
        basicSalary: basic,
        allowance,
        deduction,
        netSalary,
        payMode: b.payMode || 'Bank Transfer',
        paidDate: todayISO()
    };
    erpData.salaries.unshift(sal);
    logAction(b.actor, 'HR Payroll', `Generated salary ${sal.salId} for ${sal.empName}: ₹${netSalary}`);
    await saveStore();
    res.json({ success: true, salary: sal });
});

// Financials & Users
app.post('/api/financials/save', async (req, res) => {
    const b = req.body || {};
    const amt = r2(b.amount || 0);
    if (!b.head || amt <= 0) return res.status(400).json({ success: false, message: 'Account head and amount > 0 required.' });
    const entry = {
        finId: `FIN-${Date.now().toString().slice(-5)}`,
        date: b.date || todayISO(),
        type: b.type === 'Expense' ? 'Expense' : 'Income',
        head: String(b.head).trim(),
        mode: b.mode || 'Cash',
        amount: amt,
        remarks: String(b.remarks || '').trim(),
        by: b.actor || 'Staff'
    };
    erpData.financialEntries.unshift(entry);
    logAction(b.actor, 'Financials', `${entry.type} ₹${amt} - ${entry.head}`);
    await saveStore();
    res.json({ success: true, entry });
});

app.post('/api/users/create', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Permission denied.' });
    const b = req.body || {};
    if (!b.name || !b.username || !b.password) return res.status(400).json({ success: false, message: 'All user fields required.' });
    const cleanUser = String(b.username).trim();
    if (erpData.users.some((x) => x.username.toLowerCase() === cleanUser.toLowerCase())) {
        return res.status(400).json({ success: false, message: 'Username already exists.' });
    }
    const newUser = {
        id: `USR-${Date.now().toString().slice(-4)}`,
        name: String(b.name).trim(),
        username: cleanUser,
        password: String(b.password),
        role: b.role || 'Staff',
        permissions: ['all', 'edit'],
        status: 'Active'
    };
    erpData.users.push(newUser);
    logAction(b.actor, 'Users', `Created user ${newUser.username}`);
    await saveStore();
    res.json({ success: true, user: sanitizeUser(newUser) });
});

app.post('/api/users/delete', async (req, res) => {
    if (!canEdit(req.body.actor)) return res.status(403).json({ success: false, message: 'Permission denied.' });
    const idx = (erpData.users || []).findIndex((x) => x.id === req.body.userId);
    if (idx < 0) return res.status(404).json({ success: false, message: 'User not found.' });
    if (String(erpData.users[idx].username).toLowerCase() === 'aarif') {
        return res.status(400).json({ success: false, message: 'Super Admin cannot be deleted.' });
    }
    const removed = erpData.users.splice(idx, 1)[0];
    logAction(b.actor, 'Users', `Deleted user ${removed.username}`);
    await saveStore();
    res.json({ success: true });
});

// ==================== FRONTEND HTML ====================

const HTML = [
'<!DOCTYPE html>',
'<html lang="en">',
'<head>',
'  <meta charset="UTF-8" />',
'  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
'  <title>AR HIMS — Enterprise Hospital, Pharmacy, BME & HR Suite</title>',
'  <link rel="icon" href="data:," />',
'  <style>',
'    * { box-sizing: border-box; margin: 0; padding: 0; font-family: "Segoe UI", system-ui, sans-serif; }',
'    body { min-height: 100vh; color: #0f172a; font-size: 13px; background: #0b192c; background-image: radial-gradient(circle at 14% 16%, rgba(13, 148, 136, 0.35), transparent 44%), radial-gradient(circle at 86% 84%, rgba(2, 132, 199, 0.30), transparent 46%); }',
'    #loginWrap { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 18px; }',
'    .login-box { width: 980px; max-width: 97vw; border-radius: 24px; overflow: hidden; display: grid; grid-template-columns: 0.85fr 1.15fr; background: #f8fafc; box-shadow: 0 28px 70px rgba(0, 0, 0, 0.55); border: 1px solid rgba(255,255,255,0.25); }',
'    .left-panel { background: linear-gradient(160deg, #0f172a 0%, #115e59 58%, #0f766e 100%); color: #fff; padding: 28px 24px; display: flex; flex-direction: column; justify-content: space-between; }',
'    .logo-slot { width: 76px; height: 76px; border-radius: 18px; display: flex; align-items: center; justify-content: center; font-size: 26px; font-weight: 900; color: #99f6e4; background: rgba(255,255,255,0.14); border: 2px solid rgba(153, 246, 228, 0.65); margin-bottom: 14px; overflow: hidden; }',
'    .logo-slot img { width: 100%; height: 100%; object-fit: cover; }',
'    .left-panel h1 { font-size: 28px; font-weight: 900; line-height: 1.08; }',
'    .left-panel h1 span { display: block; font-size: 12px; letter-spacing: 2px; color: #99f6e4; margin-top: 6px; }',
'    .left-panel p { margin-top: 10px; font-size: 12.5px; line-height: 1.5; color: #ccfbf1; }',
'    .right-panel { padding: 24px 28px; display: flex; flex-direction: column; gap: 14px; }',
'    .card-sec { background: #fff; border: 1px solid #cbd5e1; border-radius: 16px; padding: 14px; }',
'    .card-sec h2, .card-sec h3 { font-size: 16px; font-weight: 900; color: #0f172a; margin-bottom: 10px; }',
'    .fld { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }',
'    .fld label { font-size: 11px; font-weight: 800; text-transform: uppercase; color: #334155; }',
'    .fld input, .fld select, .fld textarea { width: 100%; padding: 7px 10px; border: 1.5px solid #94a3b8; border-radius: 9px; font-size: 12.5px; font-weight: 700; color: #0f172a; background: #fff; outline: none; }',
'    .fld input:focus, .fld select:focus { border-color: #0d9488; }',
'    .btn-main { width: 100%; padding: 11px; border: none; border-radius: 11px; cursor: pointer; background: linear-gradient(135deg, #0d9488, #0f172a); color: #fff; font-size: 14px; font-weight: 900; }',
'    .err-msg { min-height: 16px; margin-top: 6px; font-size: 12px; font-weight: 800; color: #b91c1c; }',
'    #appWrap { display: none; min-height: 100vh; }',
'    .side { width: 245px; background: #0f172a; color: #fff; padding: 12px 10px; display: flex; flex-direction: column; gap: 4px; flex-shrink: 0; border-right: 1px solid rgba(255,255,255,0.12); }',
'    .side-hdr { display: flex; align-items: center; gap: 10px; padding: 6px 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.18); margin-bottom: 4px; }',
'    .side-logo { width: 38px; height: 38px; border-radius: 10px; background: rgba(255,255,255,0.14); display: flex; align-items: center; justify-content: center; font-weight: 900; color: #99f6e4; overflow: hidden; flex-shrink: 0; }',
'    .side-logo img { width: 100%; height: 100%; object-fit: cover; }',
'    .side h3 { color: #99f6e4; font-size: 15px; font-weight: 900; }',
'    .nav-btn { width: 100%; text-align: left; padding: 8px 11px; border: none; border-radius: 9px; background: transparent; color: #e2e8f0; font-weight: 700; font-size: 12.5px; cursor: pointer; }',
'    .nav-btn:hover, .nav-btn.active { background: #0d9488; color: #fff; }',
'    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; background: #f1f5f9; }',
'    .top { background: #fff; padding: 9px 16px; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; font-weight: 700; border-bottom: 1px solid #cbd5e1; }',
'    .work { padding: 14px; display: flex; flex-direction: column; gap: 12px; }',
'    .grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }',
'    .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }',
'    .grid2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }',
'    .stat { background: #fff; border-radius: 14px; padding: 12px 14px; box-shadow: 0 4px 14px rgba(15,23,42,0.08); border-left: 4px solid #0d9488; }',
'    .stat small { font-size: 10.5px; font-weight: 800; color: #475569; text-transform: uppercase; }',
'    .stat strong { display: block; font-size: 18px; font-weight: 900; color: #0f172a; margin-top: 3px; }',
'    .panel { background: #fff; border-radius: 14px; padding: 14px; box-shadow: 0 4px 14px rgba(15,23,42,0.08); border: 1px solid #e2e8f0; margin-bottom: 12px; }',
'    .panel h3 { font-size: 14px; font-weight: 900; color: #0f172a; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px; padding-bottom: 6px; border-bottom: 1px solid #f1f5f9; }',
'    .tbl-wrap { overflow-x: auto; background: #fff; border-radius: 10px; border: 1px solid #cbd5e1; }',
'    table { width: 100%; border-collapse: collapse; font-size: 12px; }',
'    th { background: #ccfbf1; color: #0f172a; font-weight: 800; padding: 7px 8px; text-align: left; white-space: nowrap; }',
'    td { padding: 6px 8px; border-bottom: 1px solid #e2e8f0; font-weight: 600; vertical-align: middle; }',
'    .btn { padding: 6px 10px; border: none; border-radius: 8px; font-weight: 800; font-size: 11.5px; cursor: pointer; }',
'    .btn-g { background: #0d9488; color: #fff; }',
'    .btn-r { background: #dc2626; color: #fff; }',
'    .btn-w { background: #d97706; color: #fff; }',
'    .btn-b { background: #0284c7; color: #fff; }',
'    .btn-o { background: #f8fafc; color: #0f172a; border: 1px solid #94a3b8; }',
'    .chart-box { background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 12px; padding: 12px; }',
'    .bar-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }',
'    .bar-lbl { width: 130px; font-size: 11.5px; font-weight: 800; color: #0f172a; }',
'    .bar-track { flex: 1; height: 18px; background: #e2e8f0; border-radius: 9px; overflow: hidden; }',
'    .bar-fill { height: 100%; background: linear-gradient(90deg, #0d9488, #0284c7); }',
'    .bar-val { width: 100px; text-align: right; font-size: 11.5px; font-weight: 800; color: #0f172a; }',
'    .toast { position: fixed; right: 16px; bottom: 16px; background: #0f172a; color: #fff; padding: 10px 16px; border-radius: 10px; font-weight: 700; display: none; z-index: 9999; }',
'    @media (max-width: 900px) { .login-box { grid-template-columns: 1fr; } #appWrap { flex-direction: column; } .side { width: 100%; } .grid4, .grid3, .grid2 { grid-template-columns: 1fr; } }',
'  </style>',
'</head>',
'<body>',
'  <div id="loginWrap">',
'    <div class="login-box">',
'      <div class="left-panel">',
'        <div>',
'          <div class="logo-slot" id="loginLogoBox">AR</div>',
'          <h1 id="loginBrandTitle">AR HIMS<span>ENTERPRISE SUITE</span></h1>',
'          <p>Hospital • Medical College • Pharmacy (Catalog, PO, Purchase, MRP, Sale, Return, Audit) • IPD/OPD • Lab Parameters • BME • HR Geo-Punch & Payroll.</p>',
'        </div>',
'        <div style="font-size:12px;color:#99f6e4;font-weight:700;">AR Healthcare System • Geo-Fence + Camera Ready</div>',
'      </div>',
'      <div class="right-panel">',
'        <div class="card-sec">',
'          <h2>Sign In to AR HIMS</h2>',
'          <form id="loginForm">',
'            <div class="fld"><label for="uInp">Username</label><input id="uInp" type="text" placeholder="Enter username" autocomplete="off" required /></div>',
'            <div class="fld"><label for="pInp">Password</label><input id="pInp" type="password" placeholder="Enter password" autocomplete="new-password" required /></div>',
'            <button class="btn-main" type="submit">Login</button>',
'          </form>',
'          <div class="err-msg" id="errBox"></div>',
'        </div>',
'        <div class="card-sec">',
'          <h3>Employee Self-Attendance (Geo-Fence + Photo + Password Update)</h3>',
'          <div class="grid2">',
'            <div class="fld" style="margin-bottom:6px;"><label>Employee ID *</label><input id="spEmpId" placeholder="e.g. EMP121226-001" /></div>',
'            <div class="fld" style="margin-bottom:6px;"><label>Portal Password *</label><input id="spPass" type="password" placeholder="Password" /></div>',
'          </div>',
'          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px;">',
'            <button class="btn btn-b" id="startCamBtn" type="button">Start Camera</button>',
'            <button class="btn btn-o" id="snapPhotoBtn" type="button">Click Photo</button>',
'            <video id="camVid" width="84" height="62" autoplay playsinline style="display:none;border-radius:8px;border:1px solid #94a3b8;object-fit:cover;"></video>',
'            <canvas id="camCan" width="160" height="120" style="display:none;"></canvas>',
'            <img id="camSnapPrev" width="76" height="58" style="display:none;border-radius:8px;border:2px solid #0d9488;object-fit:cover;" />',
'            <span id="geoStatusTxt" style="font-size:11px;font-weight:800;color:#0f766e;">GPS: Ready</span>',
'          </div>',
'          <div style="display:flex;gap:8px;">',
'            <button class="btn btn-g" style="flex:1;padding:8px;" id="punchInBtn" type="button">Punch IN</button>',
'            <button class="btn btn-w" style="flex:1;padding:8px;" id="punchOutBtn" type="button">Punch OUT</button>',
'          </div>',
'          <div class="err-msg" id="punchMsg" style="color:#0f766e;min-height:16px;margin-top:6px;"></div>',
'          <details style="margin-top:8px;"><summary style="cursor:pointer;font-weight:800;color:#0f172a;font-size:12px;">Change / Save My Portal Password</summary>',
'            <div class="grid2" style="margin-top:6px;">',
'              <div class="fld" style="margin-bottom:4px;"><label>Current Password</label><input id="chOldPass" type="password" /></div>',
'              <div class="fld" style="margin-bottom:4px;"><label>New Password</label><input id="chNewPass" type="password" /></div>',
'            </div>',
'            <button class="btn btn-b" id="chPassBtn" type="button">Save New Password</button>',
'          </details>',
'        </div>',
'      </div>',
'    </div>',
'  </div>',
'  <div id="appWrap">',
'    <aside class="side">',
'      <div class="side-hdr"><div class="side-logo" id="sideLogoBox">AR</div><h3 id="sideBrand">AR HIMS</h3></div>',
'      <button class="nav-btn active" data-tab="dash">Dashboard & Graphs</button>',
'      <button class="nav-btn" data-tab="inst">Institute / Logo / Geo-Fence</button>',
'      <button class="nav-btn" data-tab="pat">Patients & Appointments</button>',
'      <button class="nav-btn" data-tab="ipd">IPD Admit, Wards & Dr</button>',
'      <button class="nav-btn" data-tab="bill">Hospital Billing</button>',
'      <button class="nav-btn" data-tab="pharm">Pharmacy ERP & Catalog</button>',
'      <button class="nav-btn" data-tab="diag">Lab Parameters & Reports</button>',
'      <button class="nav-btn" data-tab="bme">BME Portable Suite</button>',
'      <button class="nav-btn" data-tab="hr">HR (Emp/Punch/Roster/Salary)</button>',
'      <button class="nav-btn" data-tab="fin">Financials & Cashbook</button>',
'      <button class="nav-btn" data-tab="usr">Users & Audit Trail</button>',
'    </aside>',
'    <div class="main">',
'      <header class="top">',
'        <div><span id="whoTxt">User</span> • <span id="dbTxt"></span></div>',
'        <div style="display:flex;gap:7px;flex-wrap:wrap;">',
'          <button class="btn btn-b" id="expJsonBtn" type="button">Backup JSON</button>',
'          <button class="btn btn-w" id="resetZeroBtn" type="button">Reset Txns to 0</button>',
'          <button class="btn btn-o" id="refBtn" type="button">Refresh</button>',
'          <button class="btn btn-r" id="outBtn" type="button">Logout</button>',
'        </div>',
'      </header>',
'      <div class="work">',
'        <!-- 1. DASHBOARD -->',
'        <section id="tab-dash" class="tab">',
'          <div class="grid4">',
'            <div class="stat"><small>Total Revenue (Hosp+Pharm)</small><strong id="sSales">₹ 0.00</strong></div>',
'            <div class="stat"><small>Total Collected</small><strong id="sPaid">₹ 0.00</strong></div>',
'            <div class="stat"><small>Total Pending Due</small><strong id="sDue">₹ 0.00</strong></div>',
'            <div class="stat"><small>Total Refund / Return</small><strong id="sRef">₹ 0.00</strong></div>',
'          </div>',
'          <div class="grid4" style="margin-top:10px;">',
'            <div class="stat"><small>Patients / Appointments</small><strong id="sPat">0 / 0</strong></div>',
'            <div class="stat"><small>IPD Admitted</small><strong id="sIpd">0</strong></div>',
'            <div class="stat"><small>Lab & Rad Reports</small><strong id="sDiag">0</strong></div>',
'            <div class="stat"><small>BME Units / HR Staff</small><strong id="sBmeEmp">0 / 0</strong></div>',
'          </div>',
'          <div class="grid2" style="margin-top:12px;">',
'            <div class="panel"><h3>Live Financial & Revenue Graph</h3><div class="chart-box" id="revChart"></div></div>',
'            <div class="panel"><h3>Department Activity & HR Graph</h3><div class="chart-box" id="deptChart"></div></div>',
'          </div>',
'          <div class="panel"><h3>Date-Wise Separate Ledger Filter <input type="date" id="dashDateFilter" style="padding:4px 8px;border-radius:7px;border:1px solid #94a3b8;" /></h3><div class="tbl-wrap"><table><thead><tr><th>Date</th><th>Ref ID</th><th>Module</th><th>Party / Patient</th><th>Mode</th><th>Net Amount</th><th>Paid</th><th>Due</th></tr></thead><tbody id="dashLedgerBody"></tbody></table></div></div>',
'        </section>',
'        <!-- 2. INSTITUTE / LOGO / GEO-FENCE -->',
'        <section id="tab-inst" class="tab" style="display:none;">',
'          <div class="panel"><h3>Institute / Medical College / Hospital / Pharmacy Master & Logo</h3>',
'            <div class="grid2"><div class="fld"><label>Upload Logo (PNG / JPG)</label><input id="inLogoFile" type="file" accept="image/*" /></div><div class="fld"><label>Logo Preview</label><div id="inLogoPrev" style="height:44px;display:flex;align-items:center;gap:8px;font-weight:800;">No logo</div></div></div>',
'            <div class="grid3"><div class="fld"><label>Organization Name *</label><input id="inName" /></div><div class="fld"><label>Type</label><select id="inType"><option>Hospital & Pharmacy</option><option>Medical College & Hospital</option><option>Pharmacy & Clinic</option><option>Diagnostic Center</option></select></div><div class="fld"><label>Tagline</label><input id="inTag" /></div></div>',
'            <div class="grid3"><div class="fld"><label>GSTIN Number</label><input id="inGst" /></div><div class="fld"><label>Drug License No</label><input id="inDl" /></div><div class="fld"><label>Hospital / College Reg No</label><input id="inReg" /></div></div>',
'            <div class="grid3"><div class="fld"><label>Phone</label><input id="inPhone" /></div><div class="fld"><label>Email</label><input id="inEmail" /></div><div class="fld"><label>State & Code</label><input id="inPos" /></div></div>',
'            <div class="fld"><label>Full Address</label><input id="inAddr" /></div>',
'            <h3 style="margin-top:8px;">Attendance Geo-Fence Area Lock (50m / 100m / Custom)</h3>',
'            <div class="grid4"><div class="fld"><label>Geo-Fence Lock</label><select id="inGeoEn"><option value="false">Disabled (Any Location)</option><option value="true">Enabled (Area Locked)</option></select></div><div class="fld"><label>Latitude</label><input id="inGeoLat" placeholder="e.g. 27.5600" /></div><div class="fld"><label>Longitude</label><input id="inGeoLng" placeholder="e.g. 77.6600" /></div><div class="fld"><label>Allowed Radius (Meters)</label><input id="inGeoRad" type="number" min="10" placeholder="50 or 100" /></div></div>',
'            <div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-b" id="pickCurrentGpsBtn" type="button">Fetch My Current GPS</button><button class="btn btn-g" id="saveInstBtn" type="button">Save Institute, Logo & Geo-Fence</button></div>',
'          </div>',
'        </section>',
'        <!-- 3. PATIENTS & APPOINTMENTS -->',
'        <section id="tab-pat" class="tab" style="display:none;">',
'          <div class="panel"><h3>Patient Registration (Save, Edit, Auto-Fetch & Print)</h3>',
'            <div class="grid4"><div class="fld"><label>UHID (Blank = Auto Serial)</label><input id="pUhid" placeholder="Auto or enter UHID to load" /></div><div class="fld"><label>Patient Name *</label><input id="pName" /></div><div class="fld"><label>Guardian / Father</label><input id="pGuard" /></div><div class="fld"><label>Mobile (10-digit) *</label><input id="pMob" maxlength="10" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Age</label><input id="pAge" type="number" min="0" /></div><div class="fld"><label>Gender</label><select id="pGen"><option>Male</option><option>Female</option><option>Other</option></select></div><div class="fld"><label>Doctor</label><select id="pDoc"></select></div><div class="fld"><label>Department</label><input id="pDept" /></div></div>',
'            <div class="grid3"><div class="fld"><label>Address</label><input id="pAddr" /></div><div class="fld"><label>Diagnosis</label><input id="pDiag" /></div><div class="fld"><label>Prescription / Rx</label><input id="pRx" /></div></div>',
'            <div style="display:flex;gap:8px;"><button class="btn btn-g" id="savePatBtn" type="button">Save / Update Patient</button><button class="btn btn-o" id="clearPatBtn" type="button">New Form</button></div>',
'            <div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>Date</th><th>UHID</th><th>Name</th><th>Mobile</th><th>Age/Sex</th><th>Doctor</th><th>Action</th></tr></thead><tbody id="patBody"></tbody></table></div>',
'          </div>',
'          <div class="panel"><h3>Appointment Booking (Auto-Fetch by UHID)</h3>',
'            <div class="grid4"><div class="fld"><label>UHID (Auto-Fetch)</label><input id="apUhid" /></div><div class="fld"><label>Patient Name *</label><input id="apName" /></div><div class="fld"><label>Mobile</label><input id="apMob" /></div><div class="fld"><label>Doctor *</label><select id="apDoc"></select></div></div>',
'            <div class="grid4"><div class="fld"><label>Date</label><input id="apDate" type="date" /></div><div class="fld"><label>Time Slot</label><input id="apTime" type="time" /></div><div class="fld"><label>Consult Fee</label><input id="apFee" type="number" min="0" /></div><div class="fld"><label>Status</label><select id="apStat"><option>Scheduled</option><option>Completed</option><option>Cancelled</option></select></div></div>',
'            <button class="btn btn-g" id="saveApptBtn" type="button">Book Appointment</button>',
'            <div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>Appt ID</th><th>Date/Time</th><th>UHID</th><th>Patient</th><th>Doctor</th><th>Fee</th><th>Status</th></tr></thead><tbody id="apptBody"></tbody></table></div>',
'          </div>',
'        </section>',
'        <!-- 4. IPD ADMIT, WARDS & DOCTORS -->',
'        <section id="tab-ipd" class="tab" style="display:none;">',
'          <div class="grid2">',
'            <div class="panel"><h3>Doctor Master Entry</h3><div class="grid3"><div class="fld"><label>Doctor Name *</label><input id="drName" /></div><div class="fld"><label>Qualification</label><input id="drQual" /></div><div class="fld"><label>Department</label><input id="drDept" /></div></div><div class="grid3"><div class="fld"><label>Reg No</label><input id="drReg" /></div><div class="fld"><label>Consult Fee</label><input id="drFee" type="number" min="0" /></div><div class="fld"><label>Mobile</label><input id="drMob" /></div></div><button class="btn btn-g" id="saveDrBtn" type="button">Save Doctor</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>ID</th><th>Doctor</th><th>Dept</th><th>Fee</th></tr></thead><tbody id="drBody"></tbody></table></div></div>',
'            <div class="panel"><h3>Ward & Bed Master</h3><div class="grid3"><div class="fld"><label>Ward Name *</label><input id="wName" /></div><div class="fld"><label>Total Beds</label><input id="wBeds" type="number" min="0" /></div><div class="fld"><label>Daily Charge</label><input id="wRate" type="number" min="0" /></div></div><button class="btn btn-g" id="saveWardBtn" type="button">Save Ward</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Ward</th><th>Total Beds</th><th>Occupied</th><th>Charge/Day</th></tr></thead><tbody id="wardBody"></tbody></table></div></div>',
'          </div>',
'          <div class="panel"><h3>IPD Admission (Auto-Fetch UHID)</h3>',
'            <div class="grid4"><div class="fld"><label>UHID (Auto-Fetch)</label><input id="iUhid" /></div><div class="fld"><label>Patient Name *</label><input id="iName" /></div><div class="fld"><label>Ward *</label><select id="iWard"></select></div><div class="fld"><label>Doctor</label><select id="iDoc"></select></div></div>',
'            <div class="grid2"><div class="fld"><label>Bed No</label><input id="iBed" /></div><div class="fld"><label>Admit Date</label><input id="iDate" type="date" /></div></div>',
'            <button class="btn btn-g" id="saveIpdBtn" type="button">Admit Patient</button>',
'            <div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>IPD No</th><th>UHID</th><th>Patient</th><th>Ward / Bed</th><th>Status</th><th>Action</th></tr></thead><tbody id="ipdBody"></tbody></table></div>',
'          </div>',
'        </section>',
'        <!-- 5. HOSPITAL BILLING -->',
'        <section id="tab-bill" class="tab" style="display:none;">',
'          <div class="panel"><h3>Hospital / Lab / Radiology Multi-Item Billing</h3>',
'            <div class="grid4"><div class="fld"><label>UHID (Auto-Fetch)</label><input id="bUhid" /></div><div class="fld"><label>Patient Name *</label><input id="bPat" /></div><div class="fld"><label>Doctor</label><select id="bDoc"></select></div><div class="fld"><label>Payment Mode</label><select id="bMode"><option>Cash</option><option>UPI / QR</option><option>Card</option><option>Credit</option></select></div></div>',
'            <div class="grid4"><div class="fld"><label>Module</label><select id="bMod"><option value="HOSPITAL">HOSPITAL</option><option value="LAB">LAB</option><option value="RADIOLOGY">RADIOLOGY</option></select></div><div class="fld"><label>Service / Test Name *</label><input id="bItem" /></div><div class="fld"><label>Qty</label><input id="bQty" type="number" min="0" /></div><div class="fld"><label>Rate</label><input id="bRate" type="number" min="0" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Discount %</label><input id="bDisc" type="number" min="0" /></div><div class="fld"><label>GST %</label><input id="bGst" type="number" min="0" /></div><div class="fld"><label>Paid Amount</label><input id="bPaid" type="number" min="0" /></div><div class="fld"><label>Refund Amount</label><input id="bRef" type="number" min="0" /></div></div>',
'            <div style="display:flex;gap:8px;"><button class="btn btn-b" id="addBillItemBtn" type="button">+ Add Item</button><button class="btn btn-g" id="saveBillBtn" type="button">Generate & Save Bill</button></div>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Module</th><th>Item</th><th>Qty</th><th>Rate</th><th>Disc%</th><th>GST%</th><th>Action</th></tr></thead><tbody id="billCartBody"></tbody></table></div>',
'          </div>',
'          <div class="panel"><h3>All Bills (Edit, Print Invoice & Delete)</h3><div class="tbl-wrap"><table><thead><tr><th>Date</th><th>Bill No</th><th>UHID</th><th>Patient</th><th>Net</th><th>Paid</th><th>Due</th><th>Mode</th><th>Actions</th></tr></thead><tbody id="billsBody"></tbody></table></div></div>',
'        </section>',
'        <!-- 6. PHARMACY ERP & PERSISTENT MEDICINE CATALOG -->',
'        <section id="tab-pharm" class="tab" style="display:none;">',
'          <div class="panel"><h3>0. Medicine Master Catalog (Set Once — Auto-Fetches in Purchase & Sale)</h3>',
'            <div class="grid4"><div class="fld"><label>Medicine Name *</label><input id="mcName" list="medMasterList" placeholder="Type or select" /></div><div class="fld"><label>Default Batch</label><input id="mcBatch" /></div><div class="fld"><label>Expiry</label><input id="mcExp" placeholder="MM/YY" /></div><div class="fld"><label>Cost Price</label><input id="mcCost" type="number" min="0" /></div></div>',
'            <div class="grid3"><div class="fld"><label>MRP</label><input id="mcMrp" type="number" min="0" /></div><div class="fld"><label>Sale Rate</label><input id="mcRate" type="number" min="0" /></div><div class="fld"><label>GST %</label><input id="mcGst" type="number" min="0" /></div></div>',
'            <button class="btn btn-g" id="saveMedCatBtn" type="button">Save Medicine Master</button>',
'            <datalist id="medMasterList"></datalist>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Medicine</th><th>Batch</th><th>Expiry</th><th>Cost</th><th>MRP</th><th>Sale Rate</th><th>GST%</th></tr></thead><tbody id="medCatBody"></tbody></table></div>',
'          </div>',
'          <div class="grid2">',
'            <div class="panel"><h3>1. Purchase Order (PO Banana & Print)</h3><div class="grid2"><div class="fld"><label>Supplier *</label><input id="poSup" /></div><div class="fld"><label>Medicine *</label><input id="poMed" list="medMasterList" /></div></div><div class="grid2"><div class="fld"><label>Order Qty</label><input id="poQty" type="number" min="0" /></div><div class="fld"><label>Est. Rate</label><input id="poRate" type="number" min="0" /></div></div><button class="btn btn-g" id="savePoBtn" type="button">Create PO</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>PO No</th><th>Supplier</th><th>Medicine</th><th>Qty</th><th>Total</th><th>Print</th></tr></thead><tbody id="poBody"></tbody></table></div></div>',
'            <div class="panel"><h3>2. Purchase Entry (Stock In — Auto-Fetch from Catalog)</h3><div class="grid3"><div class="fld"><label>Supplier</label><input id="purSup" /></div><div class="fld"><label>Bill No</label><input id="purInv" /></div><div class="fld"><label>Medicine *</label><input id="purMed" list="medMasterList" /></div></div><div class="grid4"><div class="fld"><label>Batch *</label><input id="purBatch" /></div><div class="fld"><label>Expiry</label><input id="purExp" placeholder="MM/YY" /></div><div class="fld"><label>Qty</label><input id="purQty" type="number" min="0" /></div><div class="fld"><label>Cost Price</label><input id="purCost" type="number" min="0" /></div></div><div class="grid2"><div class="fld"><label>MRP</label><input id="purMrp" type="number" min="0" /></div><div class="fld"><label>Sale Rate</label><input id="purRate" type="number" min="0" /></div></div><button class="btn btn-g" id="savePurBtn" type="button">Save Purchase</button></div>',
'          </div>',
'          <div class="panel"><h3>3. Stock & MRP / Sale Rate / Cost Change</h3><div class="tbl-wrap"><table><thead><tr><th>Medicine</th><th>Batch</th><th>Expiry</th><th>Stock Qty</th><th>Cost</th><th>MRP</th><th>Sale Rate</th><th>Update MRP/Rate</th></tr></thead><tbody id="stkBody"></tbody></table></div></div>',
'          <div class="panel"><h3>4. Pharmacy Sale (Single Batch Entry — Auto-Fetch Medicine & Batch)</h3>',
'            <div class="grid4"><div class="fld"><label>UHID (Auto-Fetch)</label><input id="phUhid" /></div><div class="fld"><label>Patient Name</label><input id="phPat" /></div><div class="fld"><label>Medicine *</label><input id="phMed" list="medMasterList" /></div><div class="fld"><label>Batch No *</label><input id="phBatch" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Qty</label><input id="phQty" type="number" min="0" /></div><div class="fld"><label>Sale Rate</label><input id="phRate" type="number" min="0" /></div><div class="fld"><label>MRP</label><input id="phMrp" type="number" min="0" /></div><div class="fld"><label>Cost Price</label><input id="phCost" type="number" min="0" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Discount %</label><input id="phDisc" type="number" min="0" /></div><div class="fld"><label>GST %</label><input id="phGst" type="number" min="0" /></div><div class="fld"><label>Paid Amount</label><input id="phPaid" type="number" min="0" /></div><div class="fld"><label>Mode</label><select id="phMode"><option>Cash</option><option>UPI / QR</option><option>Card</option><option>Credit</option></select></div></div>',
'            <button class="btn btn-g" id="savePhSaleBtn" type="button">Save Pharmacy Sale</button>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Invoice</th><th>Batch</th><th>Medicine</th><th>Qty</th><th>Ret</th><th>MRP</th><th>Net</th><th>Paid</th><th>Due</th><th>Action</th></tr></thead><tbody id="phSaleBody"></tbody></table></div>',
'          </div>',
'          <div class="grid2">',
'            <div class="panel"><h3>5. Isolated Sale Return</h3><div class="grid2"><div class="fld"><label>Invoice No *</label><input id="retInv" /></div><div class="fld"><label>Batch No *</label><input id="retBatch" /></div></div><div class="grid2"><div class="fld"><label>Return Qty *</label><input id="retQty" type="number" min="0" /></div><div class="fld"><label>Refund Mode</label><select id="retMode"><option>Cash</option><option>UPI / QR</option><option>Card</option><option>Credit</option></select></div></div><button class="btn btn-w" id="savePhRetBtn" type="button">Process Return</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Ret ID</th><th>Invoice</th><th>Batch</th><th>Qty</th><th>Refund</th></tr></thead><tbody id="phRetBody"></tbody></table></div></div>',
'            <div class="panel"><h3>6. Pharmacy Stock Audit</h3><div class="grid2"><div class="fld"><label>Medicine *</label><input id="aMed" list="medMasterList" /></div><div class="fld"><label>Batch</label><input id="aBatch" /></div></div><div class="grid3"><div class="fld"><label>Sys Qty</label><input id="aSys" type="number" min="0" /></div><div class="fld"><label>Phys Qty</label><input id="aPhys" type="number" min="0" /></div><div class="fld"><label>Rate</label><input id="aRate" type="number" min="0" /></div></div><button class="btn btn-g" id="saveAudBtn" type="button">Save Audit & Sync</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Medicine</th><th>Batch</th><th>Sys</th><th>Phys</th><th>Diff</th></tr></thead><tbody id="audBody"></tbody></table></div></div>',
'          </div>',
'        </section>',
'        <!-- 7. LAB PARAMETER MASTER & LAB/RAD REPORTS -->',
'        <section id="tab-diag" class="tab" style="display:none;">',
'          <div class="panel"><h3>0. Lab Parameter Master (Set Once — Auto-Fetches Unit & Normal Range)</h3>',
'            <div class="grid3"><div class="fld"><label>Test / Parameter Name *</label><input id="lpName" list="labParamList" placeholder="e.g. Hemoglobin / FBS / CBC" /></div><div class="fld"><label>Unit</label><input id="lpUnit" placeholder="e.g. g/dL, mg/dL" /></div><div class="fld"><label>Normal Reference Range</label><input id="lpRef" placeholder="e.g. 13.0 - 17.0" /></div></div>',
'            <button class="btn btn-g" id="saveLabParamBtn" type="button">Save Lab Parameter</button>',
'            <datalist id="labParamList"></datalist>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Parameter / Test</th><th>Unit</th><th>Normal Reference Range</th></tr></thead><tbody id="labParamBody"></tbody></table></div>',
'          </div>',
'          <div class="panel"><h3>Laboratory Result Entry & Print Report</h3>',
'            <div class="grid4"><div class="fld"><label>Test ID (Blank = New)</label><input id="lId" /></div><div class="fld"><label>UHID (Auto-Fetch)</label><input id="lUhid" /></div><div class="fld"><label>Patient *</label><input id="lPat" /></div><div class="fld"><label>Test Name * (Auto-Fetch Unit/Range)</label><input id="lTest" list="labParamList" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Result Value</label><input id="lVal" /></div><div class="fld"><label>Unit</label><input id="lUnit" /></div><div class="fld"><label>Normal Range</label><input id="lRef" /></div><div class="fld"><label>Doctor</label><select id="lDoc"></select></div></div>',
'            <button class="btn btn-g" id="saveLabBtn" type="button">Save & Verify Lab Report</button>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>ID</th><th>UHID</th><th>Patient</th><th>Test</th><th>Result</th><th>Status</th><th>Action</th></tr></thead><tbody id="labBody"></tbody></table></div>',
'          </div>',
'          <div class="panel"><h3>Radiology Findings & Print Report</h3>',
'            <div class="grid4"><div class="fld"><label>Rad ID (Blank = New)</label><input id="rId" /></div><div class="fld"><label>UHID (Auto-Fetch)</label><input id="rUhid" /></div><div class="fld"><label>Patient *</label><input id="rPat" /></div><div class="fld"><label>Study *</label><input id="rTest" /></div></div>',
'            <div class="grid2"><div class="fld"><label>Findings</label><input id="rFind" /></div><div class="fld"><label>Impression</label><input id="rImp" /></div></div>',
'            <button class="btn btn-g" id="saveRadBtn" type="button">Save & Verify Radiology</button>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>ID</th><th>UHID</th><th>Patient</th><th>Study</th><th>Impression</th><th>Action</th></tr></thead><tbody id="radBody"></tbody></table></div>',
'          </div>',
'        </section>',
'        <!-- 8. BME PORTABLE -->',
'        <section id="tab-bme" class="tab" style="display:none;">',
'          <div class="panel"><h3>BME Portable & Biomedical Equipment Management</h3>',
'            <div class="grid4"><div class="fld"><label>BME ID (Blank = New)</label><input id="bmeId" /></div><div class="fld"><label>Equipment Name *</label><input id="bmeName" /></div><div class="fld"><label>Serial No</label><input id="bmeSer" /></div><div class="fld"><label>Location</label><input id="bmeLoc" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Status</label><select id="bmeStat"><option>Operational</option><option>In Calibration</option><option>Under Maintenance</option><option>Breakdown</option></select></div><div class="fld"><label>Calibration Due</label><input id="bmeCal" type="date" /></div><div class="fld"><label>Battery Backup</label><select id="bmeBat"><option>Yes</option><option>Needs Replacement</option><option>AC Only</option></select></div><div class="fld"><label>Service Notes</label><input id="bmeNote" /></div></div>',
'            <button class="btn btn-g" id="saveBmeBtn" type="button">Save / Update BME</button>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>ID</th><th>Equipment</th><th>Serial</th><th>Location</th><th>Cal Due</th><th>Battery</th><th>Status</th><th>Edit</th></tr></thead><tbody id="bmeBody"></tbody></table></div>',
'          </div>',
'        </section>',
'        <!-- 9. HR SUITE -->',
'        <section id="tab-hr" class="tab" style="display:none;">',
'          <div class="panel"><h3>1. Employee Master (Create & Update Designation, Salary & Portal Password)</h3>',
'            <div class="grid4"><div class="fld"><label>Emp ID (Blank = Auto, Or Edit)</label><input id="eId" placeholder="Auto or click Edit" /></div><div class="fld"><label>Name *</label><input id="eName" /></div><div class="fld"><label>Designation *</label><input id="eDesig" /></div><div class="fld"><label>Department</label><input id="eDept" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Mobile</label><input id="eMob" /></div><div class="fld"><label>Basic Salary</label><input id="eBasic" type="number" min="0" /></div><div class="fld"><label>Allowance</label><input id="eAllow" type="number" min="0" /></div><div class="fld"><label>Portal Password (Self Punch)</label><input id="ePass" placeholder="Set password for Emp ID login" /></div></div>',
'            <div class="grid2"><div class="fld"><label>Bank A/c / UAN</label><input id="eBank" /></div><div class="fld"><label>Status</label><select id="eStat"><option>Active</option><option>Inactive</option></select></div></div>',
'            <div style="display:flex;gap:8px;"><button class="btn btn-g" id="saveEmpBtn" type="button">Save / Update Employee</button><button class="btn btn-o" id="clearEmpBtn" type="button">Clear Form</button></div>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Emp ID</th><th>Name</th><th>Designation</th><th>Dept</th><th>Basic</th><th>Allowance</th><th>Edit</th></tr></thead><tbody id="empBody"></tbody></table></div>',
'          </div>',
'          <div class="grid2">',
'            <div class="panel"><h3>2. Attendance & Self-Punch Records (With Photo & Distance)</h3><div class="grid2"><div class="fld"><label>Employee *</label><select id="atEmp"></select></div><div class="fld"><label>Date</label><input id="atDate" type="date" /></div></div><div class="grid3"><div class="fld"><label>Status</label><select id="atStat"><option>Present</option><option>Absent</option><option>Half Day</option><option>Leave</option></select></div><div class="fld"><label>In Time</label><input id="atIn" type="time" /></div><div class="fld"><label>Out Time</label><input id="atOut" type="time" /></div></div><button class="btn btn-g" id="saveAttBtn" type="button">Mark Attendance</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Date</th><th>Emp ID</th><th>Name</th><th>Status</th><th>In-Out</th><th>Photo</th><th>Source</th></tr></thead><tbody id="attBody"></tbody></table></div></div>',
'            <div class="panel"><h3>3. Duty Roster (Shift Schedule)</h3><div class="grid2"><div class="fld"><label>Employee *</label><select id="roEmp"></select></div><div class="fld"><label>Date</label><input id="roDate" type="date" /></div></div><div class="grid2"><div class="fld"><label>Shift</label><select id="roShift"><option>Morning (08:00 - 16:00)</option><option>Evening (16:00 - 00:00)</option><option>Night (00:00 - 08:00)</option><option>General (09:00 - 17:00)</option></select></div><div class="fld"><label>Ward / Duty Area</label><input id="roArea" /></div></div><button class="btn btn-g" id="saveRosBtn" type="button">Assign Roster</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Date</th><th>Emp</th><th>Shift</th><th>Area</th></tr></thead><tbody id="rosBody"></tbody></table></div></div>',
'          </div>',
'          <div class="panel"><h3>4. Salary Calculation (Auto-Count Present Days from Attendance) & Printable Pay Slip</h3>',
'            <div class="grid4"><div class="fld"><label>Employee *</label><select id="saEmp"></select></div><div class="fld"><label>Month</label><input id="saMonth" type="month" /></div><div class="fld"><label>Working Days</label><input id="saWdays" type="number" min="0" /></div><div class="fld"><label>Present Days (Auto)</label><input id="saPdays" type="number" min="0" /></div></div>',
'            <div class="grid4"><div class="fld"><label>Basic</label><input id="saBasic" type="number" min="0" /></div><div class="fld"><label>Allowance</label><input id="saAllow" type="number" min="0" /></div><div class="fld"><label>Deduction</label><input id="saDed" type="number" min="0" /></div><div class="fld"><label>Pay Mode</label><select id="saMode"><option>Bank Transfer</option><option>Cash</option><option>UPI</option></select></div></div>',
'            <button class="btn btn-g" id="saveSalBtn" type="button">Generate Salary</button>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Slip ID</th><th>Month</th><th>Employee</th><th>Days</th><th>Net Salary</th><th>Print Slip</th></tr></thead><tbody id="salBody"></tbody></table></div>',
'          </div>',
'        </section>',
'        <!-- 10. FINANCIALS -->',
'        <section id="tab-fin" class="tab" style="display:none;">',
'          <div class="panel"><h3>Date-Wise Separate Financial Income & Expense Ledger</h3>',
'            <div class="grid4"><div class="fld"><label>Date</label><input id="finDate" type="date" /></div><div class="fld"><label>Type</label><select id="finType"><option>Income</option><option>Expense</option></select></div><div class="fld"><label>Account Head *</label><input id="finHead" /></div><div class="fld"><label>Amount *</label><input id="finAmt" type="number" min="0" /></div></div>',
'            <div class="grid2"><div class="fld"><label>Mode</label><select id="finMode"><option>Cash</option><option>UPI / QR</option><option>Bank / Card</option></select></div><div class="fld"><label>Remarks</label><input id="finRem" /></div></div>',
'            <button class="btn btn-g" id="saveFinBtn" type="button">Save Financial Entry</button>',
'            <div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>ID</th><th>Date</th><th>Type</th><th>Head</th><th>Mode</th><th>Amount</th></tr></thead><tbody id="finBody"></tbody></table></div>',
'          </div>',
'        </section>',
'        <!-- 11. USERS & AUDIT LOG -->',
'        <section id="tab-usr" class="tab" style="display:none;">',
'          <div class="panel"><h3>User Management</h3><div class="grid4"><div class="fld"><label>Full Name *</label><input id="uFull" /></div><div class="fld"><label>Username *</label><input id="uLogin" /></div><div class="fld"><label>Password *</label><input id="uPwd" /></div><div class="fld"><label>Role</label><select id="uRole"><option>Staff</option><option>Admin</option><option>Super Admin</option></select></div></div><button class="btn btn-g" id="saveUsrBtn" type="button">Create User</button><div class="tbl-wrap" style="margin-top:8px;"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody id="usrBody"></tbody></table></div></div>',
'          <div class="panel"><h3>System Audit Trail</h3><div class="tbl-wrap"><table><thead><tr><th>Time</th><th>User</th><th>Module</th><th>Action</th></tr></thead><tbody id="logBody"></tbody></table></div></div>',
'        </section>',
'      </div>',
'    </div>',
'  </div>',
'  <div class="toast" id="toastBox"></div>',
'  <script>',
'  (function () {',
'    var ME = null;',
'    var DATA = null;',
'    var INST = {};',
'    var CART = [];',
'    var pendingLogoUrl = "";',
'    var capturedPhotoUrl = "";',
'    var camStream = null;',
'    function notify(msg) { var el = document.getElementById("toastBox"); el.textContent = msg; el.style.display = "block"; clearTimeout(window._tmr); window._tmr = setTimeout(function () { el.style.display = "none"; }, 3000); }',
'    function esc(v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }',
'    function actorName() { return ME ? ME.username : "Aarif"; }',
'    function applyBranding() {',
'      var title = INST.name || "AR HIMS";',
'      document.getElementById("sideBrand").textContent = title;',
'      document.getElementById("loginBrandTitle").innerHTML = esc(title) + "<span>ENTERPRISE SUITE</span>";',
'      if (INST.logoDataUrl) {',
'        var imgTag = "<img src=\\"" + INST.logoDataUrl + "\\" alt=\\"Logo\\" />";',
'        document.getElementById("loginLogoBox").innerHTML = imgTag;',
'        document.getElementById("sideLogoBox").innerHTML = imgTag;',
'        document.getElementById("inLogoPrev").innerHTML = "<img src=\\"" + INST.logoDataUrl + "\\" style=\\"height:38px;border-radius:6px;\\" /><span>Logo Saved</span>";',
'      } else {',
'        document.getElementById("loginLogoBox").textContent = "AR";',
'        document.getElementById("sideLogoBox").textContent = "AR";',
'        document.getElementById("inLogoPrev").textContent = "No logo uploaded";',
'      }',
'      if (INST.geoFenceEnabled) {',
'        document.getElementById("geoStatusTxt").textContent = "Geo-Fence: ON (" + (INST.geoRadiusMeters || 100) + "m)";',
'      } else {',
'        document.getElementById("geoStatusTxt").textContent = "Geo-Fence: OFF";',
'      }',
'    }',
'    document.getElementById("inLogoFile").addEventListener("change", function (e) {',
'      var file = e.target.files && e.target.files[0]; if (!file) return;',
'      var reader = new FileReader();',
'      reader.onload = function (ev) { pendingLogoUrl = ev.target.result; document.getElementById("inLogoPrev").innerHTML = "<img src=\\"" + pendingLogoUrl + "\\" style=\\"height:38px;border-radius:6px;\\" /><span>Ready to Save</span>"; };',
'      reader.readAsDataURL(file);',
'    });',
'    document.getElementById("pickCurrentGpsBtn").addEventListener("click", function () {',
'      if (!navigator.geolocation) return notify("Geolocation not supported");',
'      navigator.geolocation.getCurrentPosition(function (pos) {',
'        document.getElementById("inGeoLat").value = pos.coords.latitude.toFixed(6);',
'        document.getElementById("inGeoLng").value = pos.coords.longitude.toFixed(6);',
'        document.getElementById("inGeoEn").value = "true";',
'        notify("Fetched current GPS coordinates");',
'      }, function (err) { notify("GPS Error: " + err.message); });',
'    });',
'    document.getElementById("startCamBtn").addEventListener("click", async function () {',
'      try {',
'        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return notify("Camera API not available");',
'        camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });',
'        var vid = document.getElementById("camVid"); vid.srcObject = camStream; vid.style.display = "inline-block";',
'      } catch (err) { notify("Camera error: " + err.message); }',
'    });',
'    document.getElementById("snapPhotoBtn").addEventListener("click", function () {',
'      var vid = document.getElementById("camVid"); var can = document.getElementById("camCan");',
'      if (!camStream || vid.style.display === "none") return notify("Start camera first");',
'      var ctx = can.getContext("2d"); ctx.drawImage(vid, 0, 0, can.width, can.height);',
'      capturedPhotoUrl = can.toDataURL("image/jpeg", 0.72);',
'      var prev = document.getElementById("camSnapPrev"); prev.src = capturedPhotoUrl; prev.style.display = "inline-block";',
'      notify("Photo clicked!");',
'    });',
'    function getGeoCoords() {',
'      return new Promise(function (resolve) {',
'        if (!navigator.geolocation) return resolve(null);',
'        navigator.geolocation.getCurrentPosition(function (pos) {',
'          resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude });',
'        }, function () { resolve(null); }, { enableHighAccuracy: true, timeout: 6000 });',
'      });',
'    }',
'    async function doSelfPunch(punchType) {',
'      var msgEl = document.getElementById("punchMsg"); msgEl.textContent = "Checking location & punching...";',
'      var empId = document.getElementById("spEmpId").value.trim(); var pass = document.getElementById("spPass").value;',
'      var coords = await getGeoCoords();',
'      var payload = { empId: empId, password: pass, punchType: punchType, photoDataUrl: capturedPhotoUrl };',
'      if (coords) { payload.lat = coords.lat; payload.lng = coords.lng; }',
'      var r = await fetch("/api/hr/self-punch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });',
'      var j = await r.json();',
'      if (j.success) {',
'        var dTxt = (j.distanceMeters !== null && j.distanceMeters !== undefined) ? (" • Dist: " + j.distanceMeters + "m") : "";',
'        msgEl.style.color = "#0f766e"; msgEl.textContent = "Punch " + punchType + " recorded at " + j.time + " (" + j.attendance.empName + ")" + dTxt;',
'        document.getElementById("spPass").value = "";',
'      } else { msgEl.style.color = "#b91c1c"; msgEl.textContent = j.message || "Punch failed"; }',
'    }',
'    document.getElementById("punchInBtn").addEventListener("click", function () { doSelfPunch("IN"); });',
'    document.getElementById("punchOutBtn").addEventListener("click", function () { doSelfPunch("OUT"); });',
'    document.getElementById("chPassBtn").addEventListener("click", async function () {',
'      var empId = document.getElementById("spEmpId").value.trim();',
'      var oldPass = document.getElementById("chOldPass").value; var newPass = document.getElementById("chNewPass").value;',
'      var r = await fetch("/api/hr/self-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ empId: empId, oldPassword: oldPass, newPassword: newPass }) });',
'      var j = await r.json();',
'      if (j.success) { document.getElementById("chOldPass").value = ""; document.getElementById("chNewPass").value = ""; notify(j.message); } else notify(j.message || "Error");',
'    });',
'    function printDoc(title, bodyHtml) {',
'      var w = window.open("", "_blank", "width=880,height=720"); if (!w) return;',
'      var logoHtml = INST.logoDataUrl ? "<img src=\\"" + INST.logoDataUrl + "\\" style=\\"height:56px;width:56px;object-fit:contain;\\" />" : "";',
'      var hdr = "<div style=\\"display:flex;align-items:center;justify-content:space-between;border-bottom:2px solid #0f172a;padding-bottom:10px;margin-bottom:14px;\\">" + logoHtml + "<div style=\\"flex:1;text-align:center;\\"><h2 style=\\"margin:0;color:#0f172a;font-size:20px;\\">" + esc(INST.name || "AR HIMS") + "</h2><div style=\\"font-size:12px;\\">" + esc(INST.orgType || "") + " • " + esc(INST.address || "") + "</div><div style=\\"font-size:11px;\\">GSTIN: " + esc(INST.gstin || "-") + " | DL: " + esc(INST.drugLicense || "-") + " | Reg: " + esc(INST.regNo || "-") + " | Ph: " + esc(INST.phone || "-") + "</div></div></div>";',
'      w.document.write("<html><head><title>" + esc(title) + "</title><style>body{font-family:Segoe UI,sans-serif;padding:20px;font-size:12.5px;color:#0f172a;}table{width:100%;border-collapse:collapse;margin-top:10px;}th,td{border:1px solid #64748b;padding:7px;text-align:left;}th{background:#ccfbf1;}</style></head><body>" + hdr + bodyHtml + "<div style=\\"margin-top:34px;display:flex;justify-content:space-between;font-size:12px;\\"><span>Printed: " + esc(new Date().toLocaleString()) + "</span><b>Authorized Signatory</b></div></body></html>");',
'      w.document.close(); w.focus(); setTimeout(function () { w.print(); }, 250);',
'    }',
'    function autoFetchPatient(uhidVal, targetNameId, targetMobId) {',
'      if (!DATA || !uhidVal) return;',
'      var q = String(uhidVal).trim().toLowerCase();',
'      var p = (DATA.patients || []).find(function (x) { return String(x.uhid).toLowerCase() === q || String(x.contact) === q; });',
'      if (p) {',
'        if (targetNameId && document.getElementById(targetNameId)) document.getElementById(targetNameId).value = p.name;',
'        if (targetMobId && document.getElementById(targetMobId)) document.getElementById(targetMobId).value = p.contact;',
'        notify("Auto-fetched: " + p.name + " (" + p.uhid + ")");',
'      }',
'    }',
'    ["apUhid", "iUhid", "bUhid", "phUhid", "lUhid", "rUhid"].forEach(function (id) {',
'      var el = document.getElementById(id);',
'      if (el) el.addEventListener("change", function () {',
'        var map = { apUhid: ["apName", "apMob"], iUhid: ["iName", null], bUhid: ["bPat", null], phUhid: ["phPat", null], lUhid: ["lPat", null], rUhid: ["rPat", null] };',
'        autoFetchPatient(el.value, map[id][0], map[id][1]);',
'      });',
'    });',
'    function autoFetchMedicine(medVal, batchId, costId, mrpId, rateId, gstId) {',
'      if (!DATA || !medVal) return;',
'      var q = String(medVal).trim().toLowerCase();',
'      var st = (DATA.pharmacyStock || []).find(function (s) { return String(s.medicineName).toLowerCase() === q; });',
'      var cat = (DATA.medicineCatalog || []).find(function (c) { return String(c.medicineName).toLowerCase() === q; });',
'      var src = st || cat;',
'      if (src) {',
'        if (batchId && document.getElementById(batchId) && !document.getElementById(batchId).value) document.getElementById(batchId).value = src.batch || "";',
'        if (costId && document.getElementById(costId)) document.getElementById(costId).value = src.costPrice || 0;',
'        if (mrpId && document.getElementById(mrpId)) document.getElementById(mrpId).value = src.mrp || 0;',
'        if (rateId && document.getElementById(rateId)) document.getElementById(rateId).value = src.saleRate || src.mrp || 0;',
'        if (gstId && document.getElementById(gstId) && cat) document.getElementById(gstId).value = cat.gstPct || 0;',
'        notify("Auto-fetched medicine: " + src.medicineName);',
'      }',
'    }',
'    document.getElementById("purMed").addEventListener("change", function () { autoFetchMedicine(this.value, "purBatch", "purCost", "purMrp", "purRate", null); });',
'    document.getElementById("phMed").addEventListener("change", function () { autoFetchMedicine(this.value, "phBatch", "phCost", "phMrp", "phRate", "phGst"); });',
'    document.getElementById("lTest").addEventListener("change", function () {',
'      var q = String(this.value || "").trim().toLowerCase();',
'      var prm = (DATA && DATA.labParameters || []).find(function (p) { return String(p.testName).toLowerCase() === q; });',
'      if (prm) { document.getElementById("lUnit").value = prm.unit || ""; document.getElementById("lRef").value = prm.refRange || ""; notify("Auto-fetched lab parameter"); }',
'    });',
'    document.getElementById("pUhid").addEventListener("change", function () {',
'      var q = this.value.trim().toLowerCase();',
'      var p = (DATA && DATA.patients || []).find(function (x) { return String(x.uhid).toLowerCase() === q; });',
'      if (p) { document.getElementById("pName").value = p.name; document.getElementById("pGuard").value = p.guardian || ""; document.getElementById("pMob").value = p.contact || ""; document.getElementById("pAge").value = p.age || ""; document.getElementById("pGen").value = p.gender || "Male"; document.getElementById("pDoc").value = p.doctor || ""; document.getElementById("pDept").value = p.department || ""; document.getElementById("pAddr").value = p.address || ""; document.getElementById("pDiag").value = p.diagnosis || ""; document.getElementById("pRx").value = p.rxText || ""; notify("Loaded patient for Edit"); }',
'    });',
'    function fillSalaryFromEmp() {',
'      var empId = document.getElementById("saEmp").value; var mo = document.getElementById("saMonth").value;',
'      var emp = (DATA && DATA.employees || []).find(function (x) { return x.empId === empId; });',
'      if (emp) { document.getElementById("saBasic").value = emp.basicSalary || 0; document.getElementById("saAllow").value = emp.allowance || 0; }',
'      var pCount = (DATA && DATA.attendance || []).filter(function (a) {',
'        var matchEmp = String(a.empId) === String(empId); var matchMo = !mo || String(a.date || "").startsWith(mo);',
'        return matchEmp && matchMo && (a.status === "Present" || a.status === "Half Day");',
'      }).reduce(function (sum, a) { return sum + (a.status === "Half Day" ? 0.5 : 1); }, 0);',
'      if (empId) document.getElementById("saPdays").value = pCount;',
'    }',
'    document.getElementById("saEmp").addEventListener("change", fillSalaryFromEmp);',
'    document.getElementById("saMonth").addEventListener("change", fillSalaryFromEmp);',
'    function enterApp(u) { ME = u; sessionStorage.setItem("ar_user", JSON.stringify(u)); document.getElementById("loginWrap").style.display = "none"; document.getElementById("appWrap").style.display = "flex"; document.getElementById("whoTxt").textContent = u.name + " (" + u.role + ")"; loadData(); }',
'    function doLogout() { sessionStorage.removeItem("ar_user"); ME = null; document.getElementById("uInp").value = ""; document.getElementById("pInp").value = ""; document.getElementById("errBox").textContent = ""; document.getElementById("appWrap").style.display = "none"; document.getElementById("loginWrap").style.display = "flex"; }',
'    document.getElementById("loginForm").addEventListener("submit", async function (e) {',
'      e.preventDefault(); var errEl = document.getElementById("errBox"); errEl.textContent = "";',
'      var u = document.getElementById("uInp").value.trim(); var p = document.getElementById("pInp").value;',
'      try {',
'        var r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: p }) });',
'        var j = await r.json(); if (j && j.success && j.user) { enterApp(j.user); } else { errEl.textContent = (j && j.message) ? j.message : "Invalid Username or Password."; }',
'      } catch (err) { errEl.textContent = "Network error: " + err.message; }',
'    });',
'    document.getElementById("outBtn").addEventListener("click", doLogout);',
'    document.getElementById("refBtn").addEventListener("click", function () { loadData(); });',
'    document.getElementById("expJsonBtn").addEventListener("click", function () {',
'      var blob = new Blob([JSON.stringify({ institute: INST, data: DATA }, null, 2)], { type: "application/json" });',
'      var url = URL.createObjectURL(blob); var a = document.createElement("a"); a.href = url; a.download = "arhims-full-backup.json"; a.click(); URL.revokeObjectURL(url);',
'    });',
'    document.getElementById("resetZeroBtn").addEventListener("click", async function () {',
'      if (!confirm("Reset operational transactions to 0? (Master catalog & users will stay saved)")) return;',
'      var r = await fetch("/api/reset-zero", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { notify("Operational transactions reset to 0"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.querySelectorAll(".nav-btn").forEach(function (btn) {',
'      btn.addEventListener("click", function () {',
'        var name = btn.getAttribute("data-tab"); document.querySelectorAll(".tab").forEach(function (el) { el.style.display = "none"; });',
'        document.getElementById("tab-" + name).style.display = "block"; document.querySelectorAll(".nav-btn").forEach(function (b) { b.classList.remove("active"); }); btn.classList.add("active");',
'      });',
'    });',
'    function renderCharts(st) {',
'      var maxR = Math.max(1, Number(st.totalSales || 0), Number(st.totalPaid || 0), Number(st.finIncome || 0), Number(st.finExpense || 0), Number(st.salaryPaid || 0));',
'      var revRows = [',
'        { l: "Hospital Sales", v: Number(st.hospSales || 0) }, { l: "Pharmacy Sales", v: Number(st.phSaleAmt || 0) },',
'        { l: "Total Collected", v: Number(st.totalPaid || 0) }, { l: "Pending Due", v: Number(st.totalDue || 0) },',
'        { l: "Other Income", v: Number(st.finIncome || 0) }, { l: "Expense + Salary", v: Number(st.finExpense || 0) + Number(st.salaryPaid || 0) }',
'      ];',
'      document.getElementById("revChart").innerHTML = revRows.map(function (x) { var pct = Math.min(100, Math.round((x.v / maxR) * 100)); return "<div class=\\"bar-row\\"><div class=\\"bar-lbl\\">" + x.l + "</div><div class=\\"bar-track\\"><div class=\\"bar-fill\\" style=\\"width:" + pct + "%\\"></div></div><div class=\\"bar-val\\">₹" + x.v.toFixed(2) + "</div></div>"; }).join("");',
'      var maxD = Math.max(1, Number(st.patientsCount || 0), Number(st.apptCount || 0), Number(st.admittedCount || 0), Number(st.labCount || 0), Number(st.radCount || 0), Number(st.empCount || 0));',
'      var dRows = [',
'        { l: "Patients", v: Number(st.patientsCount || 0) }, { l: "Appointments", v: Number(st.apptCount || 0) },',
'        { l: "IPD Admitted", v: Number(st.admittedCount || 0) }, { l: "Lab Reports", v: Number(st.labCount || 0) },',
'        { l: "Radiology", v: Number(st.radCount || 0) }, { l: "BME Units", v: Number(st.bmeCount || 0) }, { l: "HR Employees", v: Number(st.empCount || 0) }',
'      ];',
'      document.getElementById("deptChart").innerHTML = dRows.map(function (x) { var pct = Math.min(100, Math.round((x.v / maxD) * 100)); return "<div class=\\"bar-row\\"><div class=\\"bar-lbl\\">" + x.l + "</div><div class=\\"bar-track\\"><div class=\\"bar-fill\\" style=\\"width:" + pct + "%\\"></div></div><div class=\\"bar-val\\">" + x.v + "</div></div>"; }).join("");',
'    }',
'    function renderDashLedger() {',
'      if (!DATA) return; var fDate = document.getElementById("dashDateFilter").value; var rows = [];',
'      (DATA.bills || []).forEach(function (b) { rows.push({ date: b.date, id: b.billNo, mod: b.billType || "Hospital", party: b.patientName, mode: b.payType, net: b.netFee, paid: b.paidAmount, due: b.dueAmount }); });',
'      (DATA.pharmacySales || []).forEach(function (s) { rows.push({ date: s.date, id: s.invoiceNo, mod: "Pharmacy", party: s.patientName || s.medicineName, mode: s.payMode, net: s.netAmount, paid: s.paidAmount, due: s.dueAmount }); });',
'      if (fDate) rows = rows.filter(function (r) { return r.date === fDate; });',
'      document.getElementById("dashLedgerBody").innerHTML = rows.map(function (r) { return "<tr><td>" + esc(r.date) + "</td><td><b>" + esc(r.id) + "</b></td><td>" + esc(r.mod) + "</td><td>" + esc(r.party) + "</td><td>" + esc(r.mode) + "</td><td>₹" + Number(r.net || 0).toFixed(2) + "</td><td>₹" + Number(r.paid || 0).toFixed(2) + "</td><td>₹" + Number(r.due || 0).toFixed(2) + "</td></tr>"; }).join("");',
'    }',
'    document.getElementById("dashDateFilter").addEventListener("change", renderDashLedger);',
'    async function loadData() {',
'      try {',
'        var r = await fetch("/api/bootstrap"); var j = await r.json(); if (!j || !j.success) return;',
'        DATA = j.erpData || {}; INST = j.institute || {}; pendingLogoUrl = INST.logoDataUrl || ""; var st = j.stats || {};',
'        applyBranding();',
'        document.getElementById("dbTxt").textContent = j.dbMode || "";',
'        document.getElementById("inName").value = INST.name || ""; document.getElementById("inType").value = INST.orgType || "Hospital & Pharmacy"; document.getElementById("inTag").value = INST.tagline || ""; document.getElementById("inGst").value = INST.gstin || ""; document.getElementById("inDl").value = INST.drugLicense || ""; document.getElementById("inReg").value = INST.regNo || ""; document.getElementById("inPhone").value = INST.phone || ""; document.getElementById("inEmail").value = INST.email || ""; document.getElementById("inPos").value = INST.placeOfSupply || ""; document.getElementById("inAddr").value = INST.address || "";',
'        document.getElementById("inGeoEn").value = String(Boolean(INST.geoFenceEnabled)); document.getElementById("inGeoLat").value = INST.geoLat || ""; document.getElementById("inGeoLng").value = INST.geoLng || ""; document.getElementById("inGeoRad").value = INST.geoRadiusMeters || 100;',
'        document.getElementById("sSales").textContent = "₹ " + Number(st.totalSales || 0).toFixed(2); document.getElementById("sPaid").textContent = "₹ " + Number(st.totalPaid || 0).toFixed(2); document.getElementById("sDue").textContent = "₹ " + Number(st.totalDue || 0).toFixed(2); document.getElementById("sRef").textContent = "₹ " + Number(st.totalRefund || 0).toFixed(2);',
'        document.getElementById("sPat").textContent = (st.patientsCount || 0) + " / " + (st.apptCount || 0); document.getElementById("sIpd").textContent = String(st.admittedCount || 0); document.getElementById("sDiag").textContent = String(Number(st.labCount || 0) + Number(st.radCount || 0)); document.getElementById("sBmeEmp").textContent = (st.bmeCount || 0) + " / " + (st.empCount || 0);',
'        renderCharts(st); renderDashLedger();',
'        document.getElementById("medMasterList").innerHTML = (DATA.medicineCatalog || []).map(function (m) { return "<option value=\\"" + esc(m.medicineName) + "\\"></option>"; }).join("");',
'        document.getElementById("medCatBody").innerHTML = (DATA.medicineCatalog || []).map(function (m) { return "<tr><td><b>" + esc(m.medicineName) + "</b></td><td>" + esc(m.batch) + "</td><td>" + esc(m.expiry) + "</td><td>₹" + Number(m.costPrice || 0).toFixed(2) + "</td><td>₹" + Number(m.mrp || 0).toFixed(2) + "</td><td>₹" + Number(m.saleRate || 0).toFixed(2) + "</td><td>" + (m.gstPct || 0) + "%</td></tr>"; }).join("");',
'        document.getElementById("labParamList").innerHTML = (DATA.labParameters || []).map(function (p) { return "<option value=\\"" + esc(p.testName) + "\\"></option>"; }).join("");',
'        document.getElementById("labParamBody").innerHTML = (DATA.labParameters || []).map(function (p) { return "<tr><td><b>" + esc(p.testName) + "</b></td><td>" + esc(p.unit) + "</td><td>" + esc(p.refRange) + "</td></tr>"; }).join("");',
'        var drOpts = "<option value=\\"\\">-- Select Doctor --</option>" + (DATA.doctors || []).map(function (d) { return "<option value=\\"" + esc(d.name) + "\\">" + esc(d.name) + " (" + esc(d.department) + ")</option>"; }).join("");',
'        ["pDoc", "apDoc", "iDoc", "bDoc", "lDoc"].forEach(function (id) { if (document.getElementById(id)) document.getElementById(id).innerHTML = drOpts; });',
'        document.getElementById("iWard").innerHTML = "<option value=\\"\\">-- Select Ward --</option>" + (DATA.wards || []).map(function (w) { return "<option value=\\"" + esc(w.wardName) + "\\">" + esc(w.wardName) + " (₹" + w.dailyCharge + "/day)</option>"; }).join("");',
'        var empOpts = "<option value=\\"\\">-- Select Employee --</option>" + (DATA.employees || []).map(function (e) { return "<option value=\\"" + esc(e.empId) + "\\">" + esc(e.empId) + " - " + esc(e.name) + "</option>"; }).join("");',
'        ["atEmp", "roEmp", "saEmp"].forEach(function (id) { if (document.getElementById(id)) document.getElementById(id).innerHTML = empOpts; });',
'        document.getElementById("drBody").innerHTML = (DATA.doctors || []).map(function (d) { return "<tr><td>" + esc(d.docId) + "</td><td><b>" + esc(d.name) + "</b></td><td>" + esc(d.department) + "</td><td>₹" + Number(d.fee || 0).toFixed(2) + "</td></tr>"; }).join("");',
'        document.getElementById("wardBody").innerHTML = (DATA.wards || []).map(function (w) { return "<tr><td><b>" + esc(w.wardName) + "</b></td><td>" + w.totalBeds + "</td><td>" + w.occupiedBeds + "</td><td>₹" + Number(w.dailyCharge || 0).toFixed(2) + "</td></tr>"; }).join("");',
'        document.getElementById("patBody").innerHTML = (DATA.patients || []).map(function (p) { return "<tr><td>" + esc(p.date) + "</td><td><b>" + esc(p.uhid) + "</b></td><td>" + esc(p.name) + "</td><td>" + esc(p.contact) + "</td><td>" + p.age + "/" + esc(p.gender) + "</td><td>" + esc(p.doctor) + "</td><td><button class=\\"btn btn-o\\" onclick=\\"editPat(\'" + esc(p.uhid) + "\')\\">Edit</button> <button class=\\"btn btn-b\\" onclick=\\"printPat(\'" + esc(p.uhid) + "\')\\">Print</button></td></tr>"; }).join("");',
'        document.getElementById("apptBody").innerHTML = (DATA.appointments || []).map(function (a) { return "<tr><td><b>" + esc(a.apptId) + "</b></td><td>" + esc(a.date) + " " + esc(a.timeSlot) + "</td><td>" + esc(a.uhid) + "</td><td>" + esc(a.patientName) + "</td><td>" + esc(a.doctor) + "</td><td>₹" + Number(a.fee || 0).toFixed(2) + "</td><td>" + esc(a.status) + "</td></tr>"; }).join("");',
'        document.getElementById("ipdBody").innerHTML = (DATA.ipdAdmissions || []).map(function (a) { var act = a.status === "Admitted" ? "<button class=\\"btn btn-w\\" onclick=\\"dischargeIpd(\'" + esc(a.ipdNo) + "\')\\">Discharge</button>" : "Discharged"; return "<tr><td><b>" + esc(a.ipdNo) + "</b></td><td>" + esc(a.uhid) + "</td><td>" + esc(a.patientName) + "</td><td>" + esc(a.ward) + " " + esc(a.bedNo) + "</td><td>" + esc(a.status) + "</td><td>" + act + "</td></tr>"; }).join("");',
'        document.getElementById("billsBody").innerHTML = (DATA.bills || []).map(function (b) { return "<tr><td>" + esc(b.date) + "</td><td><b>" + esc(b.billNo) + "</b></td><td>" + esc(b.uhid) + "</td><td>" + esc(b.patientName) + "</td><td>₹" + Number(b.netFee || 0).toFixed(2) + "</td><td>₹" + Number(b.paidAmount || 0).toFixed(2) + "</td><td>₹" + Number(b.dueAmount || 0).toFixed(2) + "</td><td>" + esc(b.payType) + "</td><td><button class=\\"btn btn-b\\" onclick=\\"printBill(\'" + esc(b.billNo) + "\')\\">Print</button> <button class=\\"btn btn-o\\" onclick=\\"editBillPaid(\'" + esc(b.billNo) + "\')\\">Edit</button> <button class=\\"btn btn-r\\" onclick=\\"delBill(\'" + esc(b.billNo) + "\')\\">Del</button></td></tr>"; }).join("");',
'        document.getElementById("poBody").innerHTML = (DATA.pharmacyPOs || []).map(function (p) { return "<tr><td><b>" + esc(p.poNo) + "</b></td><td>" + esc(p.supplier) + "</td><td>" + esc(p.medicineName) + "</td><td>" + p.qty + "</td><td>₹" + Number(p.estTotal || 0).toFixed(2) + "</td><td><button class=\\"btn btn-b\\" onclick=\\"printPo(\'" + esc(p.poNo) + "\')\\">Print</button></td></tr>"; }).join("");',
'        document.getElementById("stkBody").innerHTML = (DATA.pharmacyStock || []).map(function (s) { return "<tr><td><b>" + esc(s.medicineName) + "</b></td><td>" + esc(s.batch) + "</td><td>" + esc(s.expiry) + "</td><td>" + s.qty + "</td><td>₹" + Number(s.costPrice || 0).toFixed(2) + "</td><td>₹" + Number(s.mrp || 0).toFixed(2) + "</td><td>₹" + Number(s.saleRate || 0).toFixed(2) + "</td><td><button class=\\"btn btn-w\\" onclick=\\"changeMrp(\'" + esc(s.stockId) + "\')\\">MRP/Rate</button></td></tr>"; }).join("");',
'        document.getElementById("phSaleBody").innerHTML = (DATA.pharmacySales || []).map(function (x) { return "<tr><td><b>" + esc(x.invoiceNo) + "</b></td><td>" + esc(x.batch) + "</td><td>" + esc(x.medicineName) + "</td><td>" + x.qty + "</td><td>" + (x.returnedQty || 0) + "</td><td>₹" + Number(x.mrp || 0).toFixed(2) + "</td><td>₹" + Number(x.netAmount || 0).toFixed(2) + "</td><td>₹" + Number(x.paidAmount || 0).toFixed(2) + "</td><td>₹" + Number(x.dueAmount || 0).toFixed(2) + "</td><td><button class=\\"btn btn-b\\" onclick=\\"printPhSale(\'" + esc(x.saleId) + "\')\\">Print</button></td></tr>"; }).join("");',
'        document.getElementById("phRetBody").innerHTML = (DATA.pharmacyReturns || []).map(function (x) { return "<tr><td><b>" + esc(x.returnId) + "</b></td><td>" + esc(x.invoiceNo) + "</td><td>" + esc(x.batch) + "</td><td>" + x.returnQty + "</td><td>₹" + Number(x.returnAmount || 0).toFixed(2) + "</td></tr>"; }).join("");',
'        document.getElementById("audBody").innerHTML = (DATA.pharmacyAudits || []).map(function (a) { return "<tr><td>" + esc(a.itemName) + "</td><td>" + esc(a.batch) + "</td><td>" + a.systemQty + "</td><td>" + a.physicalQty + "</td><td>" + a.diffQty + "</td></tr>"; }).join("");',
'        document.getElementById("labBody").innerHTML = (DATA.laboratory || []).map(function (l) { return "<tr><td><b>" + esc(l.testId) + "</b></td><td>" + esc(l.uhid) + "</td><td>" + esc(l.patientName) + "</td><td>" + esc(l.testName) + "</td><td>" + esc(l.resultValue) + " " + esc(l.unit) + "</td><td>" + esc(l.status) + "</td><td><button class=\\"btn btn-o\\" onclick=\\"loadLab(\'" + esc(l.testId) + "\')\\">Result</button> <button class=\\"btn btn-b\\" onclick=\\"printLab(\'" + esc(l.testId) + "\')\\">Print</button></td></tr>"; }).join("");',
'        document.getElementById("radBody").innerHTML = (DATA.radiology || []).map(function (rd) { return "<tr><td><b>" + esc(rd.radId) + "</b></td><td>" + esc(rd.uhid) + "</td><td>" + esc(rd.patientName) + "</td><td>" + esc(rd.testName) + "</td><td>" + esc(rd.impression) + "</td><td><button class=\\"btn btn-o\\" onclick=\\"loadRad(\'" + esc(rd.radId) + "\')\\">Result</button> <button class=\\"btn btn-b\\" onclick=\\"printRad(\'" + esc(rd.radId) + "\')\\">Print</button></td></tr>"; }).join("");',
'        document.getElementById("bmeBody").innerHTML = (DATA.bmePortable || []).map(function (m) { return "<tr><td><b>" + esc(m.bmeId) + "</b></td><td>" + esc(m.name) + "</td><td>" + esc(m.serialNo) + "</td><td>" + esc(m.location) + "</td><td>" + esc(m.calDueDate) + "</td><td>" + esc(m.batteryOk) + "</td><td>" + esc(m.status) + "</td><td><button class=\\"btn btn-o\\" onclick=\\"editBme(\'" + esc(m.bmeId) + "\')\\">Edit</button></td></tr>"; }).join("");',
'        document.getElementById("empBody").innerHTML = (DATA.employees || []).map(function (e) { return "<tr><td><b>" + esc(e.empId) + "</b></td><td>" + esc(e.name) + "</td><td>" + esc(e.designation) + "</td><td>" + esc(e.department) + "</td><td>₹" + Number(e.basicSalary || 0).toFixed(2) + "</td><td>₹" + Number(e.allowance || 0).toFixed(2) + "</td><td><button class=\\"btn btn-o\\" onclick=\\"editEmp(\'" + esc(e.empId) + "\')\\">Edit</button></td></tr>"; }).join("");',
'        document.getElementById("attBody").innerHTML = (DATA.attendance || []).map(function (a) { var ph = (a.photoIn || a.photoOut) ? "<img src=\\"" + (a.photoOut || a.photoIn) + "\\" width=\\"36\\" height=\\"28\\" style=\\"border-radius:4px;object-fit:cover;\\" />" : "-"; return "<tr><td>" + esc(a.date) + "</td><td><b>" + esc(a.empId) + "</b></td><td>" + esc(a.empName) + "</td><td>" + esc(a.status) + "</td><td>" + esc(a.inTime) + " - " + esc(a.outTime) + "</td><td>" + ph + "</td><td>" + esc(a.source || "HR") + "</td></tr>"; }).join("");',
'        document.getElementById("rosBody").innerHTML = (DATA.roster || []).map(function (r) { return "<tr><td>" + esc(r.date) + "</td><td>" + esc(r.empName) + "</td><td>" + esc(r.shift) + "</td><td>" + esc(r.dutyArea) + "</td></tr>"; }).join("");',
'        document.getElementById("salBody").innerHTML = (DATA.salaries || []).map(function (s) { return "<tr><td><b>" + esc(s.salId) + "</b></td><td>" + esc(s.month) + "</td><td>" + esc(s.empName) + "</td><td>" + s.presentDays + "/" + s.workingDays + "</td><td>₹" + Number(s.netSalary || 0).toFixed(2) + "</td><td><button class=\\"btn btn-b\\" onclick=\\"printSal(\'" + esc(s.salId) + "\')\\">Slip</button></td></tr>"; }).join("");',
'        document.getElementById("finBody").innerHTML = (DATA.financialEntries || []).map(function (f) { return "<tr><td><b>" + esc(f.finId) + "</b></td><td>" + esc(f.date) + "</td><td>" + esc(f.type) + "</td><td>" + esc(f.head) + "</td><td>" + esc(f.mode) + "</td><td>₹" + Number(f.amount || 0).toFixed(2) + "</td></tr>"; }).join("");',
'        document.getElementById("usrBody").innerHTML = (DATA.users || []).map(function (u) { var del = String(u.username).toLowerCase() === "aarif" ? "-" : "<button class=\\"btn btn-r\\" onclick=\\"delUser(\'" + esc(u.id) + "\')\\">Del</button>"; return "<tr><td>" + esc(u.name) + "</td><td><b>" + esc(u.username) + "</b></td><td>" + esc(u.role) + "</td><td>" + esc(u.status || "Active") + "</td><td>" + del + "</td></tr>"; }).join("");',
'        document.getElementById("logBody").innerHTML = (DATA.auditLogs || []).slice(0, 140).map(function (lg) { return "<tr><td>" + esc(lg.time) + "</td><td><b>" + esc(lg.user) + "</b></td><td>" + esc(lg.module) + "</td><td>" + esc(lg.action) + "</td></tr>"; }).join("");',
'      } catch (err) {}',
'    }',
'    window.editEmp = function (empId) {',
'      var e = (DATA.employees || []).find(function (x) { return x.empId === empId; }); if (!e) return;',
'      document.getElementById("eId").value = e.empId; document.getElementById("eName").value = e.name; document.getElementById("eDesig").value = e.designation || ""; document.getElementById("eDept").value = e.department || ""; document.getElementById("eMob").value = e.phone || ""; document.getElementById("eBasic").value = e.basicSalary || 0; document.getElementById("eAllow").value = e.allowance || 0; document.getElementById("eBank").value = e.bankAccount || ""; document.getElementById("eStat").value = e.status || "Active"; document.getElementById("ePass").value = "";',
'      notify("Loaded " + e.empId + " for Designation / Salary / Password update");',
'    };',
'    window.editBme = function (bmeId) {',
'      var m = (DATA.bmePortable || []).find(function (x) { return x.bmeId === bmeId; }); if (!m) return;',
'      document.getElementById("bmeId").value = m.bmeId; document.getElementById("bmeName").value = m.name; document.getElementById("bmeSer").value = m.serialNo || ""; document.getElementById("bmeLoc").value = m.location || ""; document.getElementById("bmeStat").value = m.status || "Operational"; document.getElementById("bmeCal").value = m.calDueDate || ""; document.getElementById("bmeBat").value = m.batteryOk || "Yes"; document.getElementById("bmeNote").value = m.notes || ""; notify("Loaded " + m.bmeId + " for Edit");',
'    };',
'    window.editPat = function (uhid) { document.getElementById("pUhid").value = uhid; document.getElementById("pUhid").dispatchEvent(new Event("change")); };',
'    window.printPat = function (uhid) { var p = (DATA.patients || []).find(function (x) { return x.uhid === uhid; }); if (!p) return; printDoc("OPD Card " + p.uhid, "<h3>OPD REGISTRATION SLIP</h3><p><b>UHID:</b> " + esc(p.uhid) + " | <b>Date:</b> " + esc(p.date) + "</p><p><b>Patient:</b> " + esc(p.name) + " | <b>Age/Sex:</b> " + p.age + "/" + esc(p.gender) + " | <b>Mobile:</b> " + esc(p.contact) + "</p><p><b>Doctor:</b> " + esc(p.doctor) + " | <b>Dept:</b> " + esc(p.department) + "</p><p><b>Diagnosis:</b> " + esc(p.diagnosis) + "</p><div style=\\"min-height:140px;border:1px solid #cbd5e1;padding:10px;margin-top:8px;\\"><b>Rx / Advice:</b><br/>" + esc(p.rxText) + "</div>"); };',
'    window.printBill = function (billNo) { var b = (DATA.bills || []).find(function (x) { return x.billNo === billNo; }); if (!b) return; var rows = (b.items || []).map(function (i, idx) { return "<tr><td>" + (idx + 1) + "</td><td>" + esc(i.name) + "</td><td>" + i.qty + "</td><td>₹" + Number(i.rate).toFixed(2) + "</td><td>" + i.discPct + "%</td><td>" + i.gstPct + "%</td><td>₹" + Number(i.lineTotal).toFixed(2) + "</td></tr>"; }).join(""); printDoc("Invoice " + b.billNo, "<h3>TAX / HOSPITAL INVOICE</h3><p><b>Bill No:</b> " + esc(b.billNo) + " | <b>Date:</b> " + esc(b.date) + " | <b>UHID:</b> " + esc(b.uhid) + "</p><p><b>Patient:</b> " + esc(b.patientName) + " | <b>Doctor:</b> " + esc(b.doctor) + " | <b>Mode:</b> " + esc(b.payType) + "</p><table><thead><tr><th>#</th><th>Service</th><th>Qty</th><th>Rate</th><th>Disc</th><th>GST</th><th>Total</th></tr></thead><tbody>" + rows + "</tbody></table><p style=\\"margin-top:10px;text-align:right;\\"><b>Net Payable: ₹" + Number(b.netFee).toFixed(2) + " | Paid: ₹" + Number(b.paidAmount).toFixed(2) + " | Due: ₹" + Number(b.dueAmount).toFixed(2) + "</b></p>"); };',
'    window.editBillPaid = async function (billNo) { var val = prompt("Enter updated Paid Amount for " + billNo + ":"); if (val === null) return; var r = await fetch("/api/bills/edit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ billNo: billNo, paidAmount: Number(val || 0), actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("Bill updated"); loadData(); } else notify(j.message || "Error"); };',
'    window.delBill = async function (billNo) { if (!confirm("Delete bill " + billNo + "?")) return; var r = await fetch("/api/bills/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ billNo: billNo, actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("Bill deleted"); loadData(); } else notify(j.message || "Error"); };',
'    window.dischargeIpd = async function (ipdNo) { var paid = prompt("Final Paid Amount on Discharge:", "0"); if (paid === null) return; var r = await fetch("/api/ipd/discharge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ipdNo: ipdNo, paidAmount: Number(paid || 0), actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("Patient Discharged & Final Bill Created"); loadData(); } else notify(j.message || "Error"); };',
'    window.printPo = function (poNo) { var p = (DATA.pharmacyPOs || []).find(function (x) { return x.poNo === poNo; }); if (!p) return; printDoc("PO " + p.poNo, "<h3>PHARMACY PURCHASE ORDER</h3><p><b>PO No:</b> " + esc(p.poNo) + " | <b>Date:</b> " + esc(p.date) + " | <b>Supplier:</b> " + esc(p.supplier) + "</p><table><thead><tr><th>Medicine</th><th>Qty</th><th>Est Rate</th><th>Est Total</th></tr></thead><tbody><tr><td>" + esc(p.medicineName) + "</td><td>" + p.qty + "</td><td>₹" + Number(p.estRate).toFixed(2) + "</td><td>₹" + Number(p.estTotal).toFixed(2) + "</td></tr></tbody></table>"); };',
'    window.changeMrp = async function (stockId) { var mrp = prompt("Enter New MRP:"); if (mrp === null) return; var rate = prompt("Enter New Sale Rate:", mrp); if (rate === null) return; var r = await fetch("/api/pharmacy/stock/mrp-update", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ stockId: stockId, mrp: Number(mrp || 0), saleRate: Number(rate || 0), actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("MRP & Rate updated"); loadData(); } else notify(j.message || "Error"); };',
'    window.printPhSale = function (saleId) { var s = (DATA.pharmacySales || []).find(function (x) { return x.saleId === saleId; }); if (!s) return; printDoc("Pharmacy Bill " + s.invoiceNo, "<h3>PHARMACY TAX INVOICE</h3><p><b>Invoice:</b> " + esc(s.invoiceNo) + " | <b>Date:</b> " + esc(s.date) + " | <b>Patient:</b> " + esc(s.patientName) + "</p><table><thead><tr><th>Medicine</th><th>Batch</th><th>Qty</th><th>MRP</th><th>Rate</th><th>Net</th></tr></thead><tbody><tr><td>" + esc(s.medicineName) + "</td><td>" + esc(s.batch) + "</td><td>" + s.qty + "</td><td>₹" + Number(s.mrp).toFixed(2) + "</td><td>₹" + Number(s.rate).toFixed(2) + "</td><td>₹" + Number(s.netAmount).toFixed(2) + "</td></tr></tbody></table>"); };',
'    window.loadLab = function (id) { var l = (DATA.laboratory || []).find(function (x) { return x.testId === id; }); if (!l) return; document.getElementById("lId").value = l.testId; document.getElementById("lUhid").value = l.uhid; document.getElementById("lPat").value = l.patientName; document.getElementById("lTest").value = l.testName; document.getElementById("lVal").value = l.resultValue || ""; document.getElementById("lUnit").value = l.unit || ""; document.getElementById("lRef").value = l.refRange || ""; };',
'    window.printLab = function (id) { var l = (DATA.laboratory || []).find(function (x) { return x.testId === id; }); if (!l) return; printDoc("Lab Report " + l.testId, "<h3>PATHOLOGY / LAB REPORT</h3><p><b>Report ID:</b> " + esc(l.testId) + " | <b>UHID:</b> " + esc(l.uhid) + " | <b>Patient:</b> " + esc(l.patientName) + "</p><table><thead><tr><th>Test Name</th><th>Result</th><th>Unit</th><th>Reference Range</th></tr></thead><tbody><tr><td>" + esc(l.testName) + "</td><td><b>" + esc(l.resultValue) + "</b></td><td>" + esc(l.unit) + "</td><td>" + esc(l.refRange) + "</td></tr></tbody></table>"); };',
'    window.loadRad = function (id) { var r = (DATA.radiology || []).find(function (x) { return x.radId === id; }); if (!r) return; document.getElementById("rId").value = r.radId; document.getElementById("rUhid").value = r.uhid; document.getElementById("rPat").value = r.patientName; document.getElementById("rTest").value = r.testName; document.getElementById("rFind").value = r.findings || ""; document.getElementById("rImp").value = r.impression || ""; };',
'    window.printRad = function (id) { var r = (DATA.radiology || []).find(function (x) { return x.radId === id; }); if (!r) return; printDoc("Radiology " + r.radId, "<h3>RADIOLOGY / IMAGING REPORT</h3><p><b>Report ID:</b> " + esc(r.radId) + " | <b>UHID:</b> " + esc(r.uhid) + " | <b>Patient:</b> " + esc(r.patientName) + "</p><p><b>Study:</b> " + esc(r.testName) + "</p><p><b>Findings:</b> " + esc(r.findings) + "</p><p><b>Impression:</b> " + esc(r.impression) + "</p>"); };',
'    window.printSal = function (salId) { var s = (DATA.salaries || []).find(function (x) { return x.salId === salId; }); if (!s) return; printDoc("Salary Slip " + s.salId, "<h3>EMPLOYEE SALARY SLIP (" + esc(s.month) + ")</h3><p><b>Slip ID:</b> " + esc(s.salId) + " | <b>Emp ID:</b> " + esc(s.empId) + " | <b>Name:</b> " + esc(s.empName) + "</p><table><thead><tr><th>Present/Working</th><th>Basic</th><th>Allowance</th><th>Deduction</th><th>Net Paid</th></tr></thead><tbody><tr><td>" + s.presentDays + "/" + s.workingDays + "</td><td>₹" + Number(s.basicSalary).toFixed(2) + "</td><td>₹" + Number(s.allowance).toFixed(2) + "</td><td>₹" + Number(s.deduction).toFixed(2) + "</td><td><b>₹" + Number(s.netSalary).toFixed(2) + "</b></td></tr></tbody></table>"); };',
'    window.delUser = async function (userId) { if (!confirm("Delete user?")) return; var r = await fetch("/api/users/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: userId, actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("User deleted"); loadData(); } else notify(j.message || "Error"); };',
'    document.getElementById("saveInstBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/institute/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: document.getElementById("inName").value, logoDataUrl: pendingLogoUrl, orgType: document.getElementById("inType").value, tagline: document.getElementById("inTag").value, gstin: document.getElementById("inGst").value, drugLicense: document.getElementById("inDl").value, regNo: document.getElementById("inReg").value, phone: document.getElementById("inPhone").value, email: document.getElementById("inEmail").value, placeOfSupply: document.getElementById("inPos").value, address: document.getElementById("inAddr").value, geoFenceEnabled: document.getElementById("inGeoEn").value === "true", geoLat: document.getElementById("inGeoLat").value, geoLng: document.getElementById("inGeoLng").value, geoRadiusMeters: Number(document.getElementById("inGeoRad").value || 100), actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { notify("Institute, Logo & Geo-Fence saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveMedCatBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/catalog/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ medicineName: document.getElementById("mcName").value, batch: document.getElementById("mcBatch").value, expiry: document.getElementById("mcExp").value, costPrice: Number(document.getElementById("mcCost").value || 0), mrp: Number(document.getElementById("mcMrp").value || 0), saleRate: Number(document.getElementById("mcRate").value || 0), gstPct: Number(document.getElementById("mcGst").value || 0), actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["mcName", "mcBatch", "mcExp", "mcCost", "mcMrp", "mcRate", "mcGst"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Medicine Master saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveLabParamBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/lab/parameter/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ testName: document.getElementById("lpName").value, unit: document.getElementById("lpUnit").value, refRange: document.getElementById("lpRef").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["lpName", "lpUnit", "lpRef"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Lab Parameter saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("clearPatBtn").addEventListener("click", function () { ["pUhid", "pName", "pGuard", "pMob", "pAge", "pDept", "pAddr", "pDiag", "pRx"].forEach(function (id) { document.getElementById(id).value = ""; }); });',
'    document.getElementById("savePatBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/patients/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("pUhid").value, name: document.getElementById("pName").value, guardian: document.getElementById("pGuard").value, contact: document.getElementById("pMob").value, age: Number(document.getElementById("pAge").value || 0), gender: document.getElementById("pGen").value, doctor: document.getElementById("pDoc").value, department: document.getElementById("pDept").value, address: document.getElementById("pAddr").value, diagnosis: document.getElementById("pDiag").value, rxText: document.getElementById("pRx").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { document.getElementById("clearPatBtn").click(); notify("Saved Patient: " + j.patient.uhid); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveApptBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/appointments/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("apUhid").value, patientName: document.getElementById("apName").value, contact: document.getElementById("apMob").value, doctor: document.getElementById("apDoc").value, date: document.getElementById("apDate").value, timeSlot: document.getElementById("apTime").value, fee: Number(document.getElementById("apFee").value || 0), status: document.getElementById("apStat").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["apUhid", "apName", "apMob", "apFee"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Appointment booked: " + j.appointment.apptId); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveDrBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/doctors/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: document.getElementById("drName").value, qualification: document.getElementById("drQual").value, department: document.getElementById("drDept").value, regNo: document.getElementById("drReg").value, fee: Number(document.getElementById("drFee").value || 0), phone: document.getElementById("drMob").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["drName", "drQual", "drDept", "drReg", "drFee", "drMob"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Doctor saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveWardBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/wards/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wardName: document.getElementById("wName").value, totalBeds: Number(document.getElementById("wBeds").value || 0), dailyCharge: Number(document.getElementById("wRate").value || 0), actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["wName", "wBeds", "wRate"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Ward saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveIpdBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/ipd/admit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("iUhid").value, patientName: document.getElementById("iName").value, ward: document.getElementById("iWard").value, bedNo: document.getElementById("iBed").value, doctor: document.getElementById("iDoc").value, admitDate: document.getElementById("iDate").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["iUhid", "iName", "iBed"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Admitted: " + j.admission.ipdNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    function renderCart() { document.getElementById("billCartBody").innerHTML = CART.map(function (c, idx) { return "<tr><td>" + esc(c.module) + "</td><td>" + esc(c.name) + "</td><td>" + c.qty + "</td><td>₹" + c.rate + "</td><td>" + c.discPct + "%</td><td>" + c.gstPct + "%</td><td><button class=\\"btn btn-r\\" onclick=\\"rmCart(" + idx + ")\\">X</button></td></tr>"; }).join(""); }',
'    window.rmCart = function (idx) { CART.splice(idx, 1); renderCart(); };',
'    document.getElementById("addBillItemBtn").addEventListener("click", function () {',
'      var nm = document.getElementById("bItem").value.trim(); if (!nm) return notify("Enter item name");',
'      CART.push({ module: document.getElementById("bMod").value, name: nm, qty: Number(document.getElementById("bQty").value || 0), rate: Number(document.getElementById("bRate").value || 0), discPct: Number(document.getElementById("bDisc").value || 0), gstPct: Number(document.getElementById("bGst").value || 0) });',
'      ["bItem", "bQty", "bRate", "bDisc", "bGst"].forEach(function (id) { document.getElementById(id).value = ""; }); renderCart();',
'    });',
'    document.getElementById("saveBillBtn").addEventListener("click", async function () {',
'      if (!CART.length && document.getElementById("bItem").value.trim()) document.getElementById("addBillItemBtn").click();',
'      if (!CART.length) return notify("Add at least 1 item");',
'      var r = await fetch("/api/bills/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("bUhid").value, patientName: document.getElementById("bPat").value, doctor: document.getElementById("bDoc").value, payType: document.getElementById("bMode").value, paidAmount: Number(document.getElementById("bPaid").value || 0), refundAmount: Number(document.getElementById("bRef").value || 0), items: CART, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { CART = []; renderCart(); ["bUhid", "bPat", "bPaid", "bRef"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Bill generated: " + j.bill.billNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("savePoBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/po/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ supplier: document.getElementById("poSup").value, medicineName: document.getElementById("poMed").value, qty: Number(document.getElementById("poQty").value || 0), estRate: Number(document.getElementById("poRate").value || 0), actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["poSup", "poMed", "poQty", "poRate"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("PO created: " + j.po.poNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("savePurBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/purchase/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ supplier: document.getElementById("purSup").value, invoiceNo: document.getElementById("purInv").value, medicineName: document.getElementById("purMed").value, batch: document.getElementById("purBatch").value, expiry: document.getElementById("purExp").value, qty: Number(document.getElementById("purQty").value || 0), costPrice: Number(document.getElementById("purCost").value || 0), mrp: Number(document.getElementById("purMrp").value || 0), saleRate: Number(document.getElementById("purRate").value || 0), actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["purSup", "purInv", "purMed", "purBatch", "purExp", "purQty", "purCost", "purMrp", "purRate"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Purchase added to stock"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("savePhSaleBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/sale/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("phUhid").value, patientName: document.getElementById("phPat").value, medicineName: document.getElementById("phMed").value, batch: document.getElementById("phBatch").value, qty: Number(document.getElementById("phQty").value || 0), rate: Number(document.getElementById("phRate").value || 0), mrp: Number(document.getElementById("phMrp").value || 0), costPrice: Number(document.getElementById("phCost").value || 0), discPct: Number(document.getElementById("phDisc").value || 0), gstPct: Number(document.getElementById("phGst").value || 0), paidAmount: Number(document.getElementById("phPaid").value || 0), payMode: document.getElementById("phMode").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["phUhid", "phPat", "phMed", "phBatch", "phQty", "phRate", "phMrp", "phCost", "phDisc", "phGst", "phPaid"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Pharmacy sale saved: " + j.sale.invoiceNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("savePhRetBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/return/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invoiceNo: document.getElementById("retInv").value, batch: document.getElementById("retBatch").value, returnQty: Number(document.getElementById("retQty").value || 0), refundMode: document.getElementById("retMode").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["retInv", "retBatch", "retQty"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Return processed"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveAudBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/audit/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemName: document.getElementById("aMed").value, batch: document.getElementById("aBatch").value, systemQty: Number(document.getElementById("aSys").value || 0), physicalQty: Number(document.getElementById("aPhys").value || 0), rate: Number(document.getElementById("aRate").value || 0), syncStock: true, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["aMed", "aBatch", "aSys", "aPhys", "aRate"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Audit saved & stock synced"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveLabBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/lab/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ testId: document.getElementById("lId").value, uhid: document.getElementById("lUhid").value, patientName: document.getElementById("lPat").value, testName: document.getElementById("lTest").value, resultValue: document.getElementById("lVal").value, unit: document.getElementById("lUnit").value, refRange: document.getElementById("lRef").value, doctorName: document.getElementById("lDoc").value, verified: true, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["lId", "lUhid", "lPat", "lTest", "lVal", "lUnit", "lRef"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Lab report verified"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveRadBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/radiology/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ radId: document.getElementById("rId").value, uhid: document.getElementById("rUhid").value, patientName: document.getElementById("rPat").value, testName: document.getElementById("rTest").value, findings: document.getElementById("rFind").value, impression: document.getElementById("rImp").value, verified: true, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["rId", "rUhid", "rPat", "rTest", "rFind", "rImp"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Radiology report verified"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveBmeBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/bme/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bmeId: document.getElementById("bmeId").value, name: document.getElementById("bmeName").value, serialNo: document.getElementById("bmeSer").value, location: document.getElementById("bmeLoc").value, status: document.getElementById("bmeStat").value, calDueDate: document.getElementById("bmeCal").value, batteryOk: document.getElementById("bmeBat").value, notes: document.getElementById("bmeNote").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["bmeId", "bmeName", "bmeSer", "bmeLoc", "bmeCal", "bmeNote"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("BME saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("clearEmpBtn").addEventListener("click", function () { ["eId", "eName", "eDesig", "eDept", "eMob", "eBasic", "eAllow", "ePass", "eBank"].forEach(function (id) { document.getElementById(id).value = ""; }); });',
'    document.getElementById("saveEmpBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/hr/employee/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ empId: document.getElementById("eId").value, name: document.getElementById("eName").value, designation: document.getElementById("eDesig").value, department: document.getElementById("eDept").value, phone: document.getElementById("eMob").value, basicSalary: Number(document.getElementById("eBasic").value || 0), allowance: Number(document.getElementById("eAllow").value || 0), portalPassword: document.getElementById("ePass").value, bankAccount: document.getElementById("eBank").value, status: document.getElementById("eStat").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { document.getElementById("clearEmpBtn").click(); notify("Saved Employee: " + j.employee.empId); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveAttBtn").addEventListener("click", async function () {',
'      var sel = document.getElementById("atEmp"); var empName = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text.split(" - ")[1] || "" : "";',
'      var r = await fetch("/api/hr/attendance/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ empId: sel.value, empName: empName, date: document.getElementById("atDate").value, status: document.getElementById("atStat").value, inTime: document.getElementById("atIn").value, outTime: document.getElementById("atOut").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { notify("Attendance marked"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveRosBtn").addEventListener("click", async function () {',
'      var sel = document.getElementById("roEmp"); var empName = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text.split(" - ")[1] || "" : "";',
'      var r = await fetch("/api/hr/roster/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ empId: sel.value, empName: empName, date: document.getElementById("roDate").value, shift: document.getElementById("roShift").value, dutyArea: document.getElementById("roArea").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { document.getElementById("roArea").value = ""; notify("Roster assigned"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveSalBtn").addEventListener("click", async function () {',
'      var sel = document.getElementById("saEmp"); var empName = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text.split(" - ")[1] || "" : "";',
'      var r = await fetch("/api/hr/salary/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ empId: sel.value, empName: empName, month: document.getElementById("saMonth").value, workingDays: Number(document.getElementById("saWdays").value || 0), presentDays: Number(document.getElementById("saPdays").value || 0), basicSalary: Number(document.getElementById("saBasic").value || 0), allowance: Number(document.getElementById("saAllow").value || 0), deduction: Number(document.getElementById("saDed").value || 0), payMode: document.getElementById("saMode").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["saWdays", "saPdays", "saDed"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Salary generated: ₹" + j.salary.netSalary); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveFinBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/financials/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date: document.getElementById("finDate").value, type: document.getElementById("finType").value, head: document.getElementById("finHead").value, amount: Number(document.getElementById("finAmt").value || 0), mode: document.getElementById("finMode").value, remarks: document.getElementById("finRem").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["finHead", "finAmt", "finRem"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Financial entry saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveUsrBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/users/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: document.getElementById("uFull").value, username: document.getElementById("uLogin").value, password: document.getElementById("uPwd").value, role: document.getElementById("uRole").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["uFull", "uLogin", "uPwd"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("User created"); loadData(); } else notify(j.message || "Error");',
'    });',
'    var saved = sessionStorage.getItem("ar_user");',
'    if (saved) { try { enterApp(JSON.parse(saved)); } catch (e) {} }',
'  })();',
'  </script>',
'</body>',
'</html>'
].join('\n');

app.get('/', (req, res) => {
    res.type('html').send(HTML);
});

loadStore()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`AR HIMS running on port ${PORT} (${APP_URL})`);
        });
    })
    .catch((err) => {
        console.error('Startup error:', err.message);
        app.listen(PORT, () => {
            console.log(`AR HIMS running on port ${PORT}`);
        });
    });