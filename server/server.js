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

app.use(express.json({ limit: '20mb' }));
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

function nowIST() {
    return new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' });
}

function nowInputDT() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(new Date());
    const get = (t) => {
        const found = parts.find((p) => p.type === t);
        return found ? found.value : '00';
    };
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

let instituteInfo = {
    name: 'AR HIMS',
    tagline: 'Hospital • IPD/OPD • Lab & Radiology • Pharmacy • BME Portable • Financials & Audit',
    address: 'Badahara Rani, Maharajganj, Uttar Pradesh',
    gstin: '',
    phone: '',
    placeOfSupply: 'Uttar Pradesh (09)'
};

let dailySeq = { date: '', count: 1 };
function getNextUHID() {
    const d = todayISO().split('-');
    const code = `${d[2]}${d[1]}${d[0].slice(-2)}`;
    if (dailySeq.date !== code) {
        dailySeq.date = code;
        dailySeq.count = 1;
    }
    return `AR${code}-${String(dailySeq.count).padStart(2, '0')}`;
}

function incUHID() {
    getNextUHID();
    dailySeq.count += 1;
}

function recalcBill(raw) {
    const items = (Array.isArray(raw.items) ? raw.items : []).map((it) => {
        const cancelled = Boolean(it.cancelled);
        const qty = Math.max(0, Number(it.qty || 0));
        const rate = r2(it.rate || 0);
        const mrp = r2(it.mrp !== undefined ? it.mrp : rate);
        const costPrice = r2(it.costPrice !== undefined ? it.costPrice : 0);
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
            name: String(it.name || 'Service / Item').trim(),
            batch: String(it.batch || '').trim(),
            qty,
            rate,
            mrp,
            costPrice,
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

    return {
        items,
        totalGross,
        totalDisc,
        totalTaxable,
        totalGst,
        adjustAmount,
        refundAmount,
        netFee,
        paidAmount,
        dueAmount
    };
}

const SEED_USERS = [
    { id: 'USR-1', name: 'Aarif Rabbani', username: 'Aarif', password: '786', role: 'Super Admin', permissions: ['all', 'edit'], status: 'Active' },
    { id: 'USR-2', name: 'Admin User', username: 'admin', password: '123', role: 'Admin', permissions: ['all', 'edit'], status: 'Active' },
    { id: 'USR-3', name: 'Staff User', username: 'staff', password: '123', role: 'Staff', permissions: ['dashboard', 'patients', 'ipd', 'billing', 'pharmacy', 'lab', 'radiology', 'bme', 'financials'], status: 'Active' }
];

function createZeroData() {
    return {
        users: SEED_USERS.map((u) => Object.assign({}, u)),
        patients: [],
        ipdAdmissions: [],
        wards: [
            { wardName: 'General Ward', totalBeds: 0, occupiedBeds: 0, dailyCharge: 0 },
            { wardName: 'Private Room', totalBeds: 0, occupiedBeds: 0, dailyCharge: 0 },
            { wardName: 'ICU', totalBeds: 0, occupiedBeds: 0, dailyCharge: 0 }
        ],
        bills: [],
        pharmacySales: [],
        pharmacyReturns: [],
        laboratory: [],
        radiology: [],
        bmePortable: [],
        financialEntries: [],
        pharmacyStock: [],
        pharmacyAudits: [],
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
    const snap = { instituteInfo, dailySeq, erpData };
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
    if (p.instituteInfo) instituteInfo = Object.assign(instituteInfo, p.instituteInfo);
    if (p.dailySeq) dailySeq = Object.assign(dailySeq, p.dailySeq);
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
    if (erpData.auditLogs.length > 500) {
        erpData.auditLogs.length = 500;
    }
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

// ==================== API ROUTES ====================

app.get('/api/bootstrap', (req, res) => {
    const bills = erpData.bills || [];
    const phSales = erpData.pharmacySales || [];
    const phReturns = erpData.pharmacyReturns || [];

    const hospSales = r2(bills.reduce((s, b) => s + Number(b.netFee || 0), 0));
    const hospPaid = r2(bills.reduce((s, b) => s + Number(b.paidAmount || 0), 0));
    const hospDue = r2(bills.reduce((s, b) => s + Number(b.dueAmount || 0), 0));
    const hospRefund = r2(bills.reduce((s, b) => s + Number(b.refundAmount || 0), 0));

    const phSaleAmt = r2(phSales.reduce((s, x) => s + Number(x.netAmount || 0), 0));
    const phPaidAmt = r2(phSales.reduce((s, x) => s + Number(x.paidAmount || 0), 0));
    const phDueAmt = r2(phSales.reduce((s, x) => s + Number(x.dueAmount || 0), 0));
    const phRetAmt = r2(phReturns.reduce((s, x) => s + Number(x.returnAmount || 0), 0));

    const totalSales = r2(hospSales + phSaleAmt);
    const totalPaid = r2(hospPaid + phPaidAmt);
    const totalDue = r2(hospDue + phDueAmt);
    const totalRefund = r2(hospRefund + phRetAmt);

    const admittedList = (erpData.ipdAdmissions || []).filter((a) => a.status !== 'Discharged');
    const dischargedList = (erpData.ipdAdmissions || []).filter((a) => a.status === 'Discharged');

    const safeStore = Object.assign({}, erpData, {
        users: (erpData.users || []).map(sanitizeUser)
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
            patientsCount: (erpData.patients || []).length,
            admittedCount: admittedList.length,
            dischargedCount: dischargedList.length,
            labCount: (erpData.laboratory || []).length,
            radCount: (erpData.radiology || []).length,
            bmeCount: (erpData.bmePortable || []).length
        },
        erpData: safeStore
    });
});

app.post('/api/reset-zero', async (req, res) => {
    if (!canEdit(req.body && req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Permission denied.' });
    }
    const keepUsers = (Array.isArray(erpData.users) && erpData.users.length)
        ? erpData.users.map((u) => Object.assign({}, u))
        : SEED_USERS.map((u) => Object.assign({}, u));
    erpData = createZeroData();
    erpData.users = keepUsers;
    dailySeq = { date: '', count: 1 };
    logAction(req.body.actor, 'System', 'Reset all operational data to 0');
    await saveStore();
    res.json({ success: true });
});

app.post('/api/login', async (req, res) => {
    try {
        const u = String((req.body && req.body.username) || '').trim();
        const p = String((req.body && req.body.password) || '');
        if (!u || !p) {
            return res.status(400).json({ success: false, message: 'Username and password required.' });
        }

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

        if (!user) {
            return res.status(401).json({ success: false, message: 'Invalid Username or Password.' });
        }

        if (String(user.status || 'Active').toLowerCase() === 'deactivated') {
            return res.status(403).json({ success: false, message: 'Account deactivated by Admin.' });
        }

        const token = crypto.randomBytes(24).toString('hex');
        ACTIVE_SESSIONS.set(token, { username: user.username, createdAt: Date.now() });
        logAction(user.username, 'Auth', 'Logged in');
        await saveStore();

        return res.json({ success: true, token, user: sanitizeUser(user) });
    } catch (err) {
        console.error('Login error:', err);
        return res.status(500).json({ success: false, message: 'Login server error: ' + err.message });
    }
});

app.post('/api/users/create', async (req, res) => {
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Only Admin / Super Admin / Edit user can create users.' });
    }
    const body = req.body || {};
    if (!body.name || !body.username || !body.password) {
        return res.status(400).json({ success: false, message: 'Name, username and password required.' });
    }
    const cleanUser = String(body.username).trim();
    if (erpData.users.some((x) => x.username.toLowerCase() === cleanUser.toLowerCase())) {
        return res.status(400).json({ success: false, message: 'Username already exists.' });
    }
    const newUser = {
        id: `USR-${Date.now().toString().slice(-4)}`,
        name: String(body.name).trim(),
        username: cleanUser,
        password: String(body.password),
        role: body.role || 'Staff',
        permissions: Array.isArray(body.permissions) && body.permissions.length
            ? body.permissions
            : ['dashboard', 'patients', 'ipd', 'billing', 'pharmacy', 'lab', 'radiology', 'bme', 'financials'],
        status: 'Active'
    };
    erpData.users.push(newUser);
    logAction(req.body.actor, 'Users', `Created user ${newUser.username}`);
    await saveStore();
    res.json({ success: true, user: sanitizeUser(newUser) });
});

app.post('/api/users/update', async (req, res) => {
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Permission denied.' });
    }
    const target = (erpData.users || []).find((x) => x.id === req.body.userId);
    if (!target) return res.status(404).json({ success: false, message: 'User not found.' });
    if (req.body.name) target.name = String(req.body.name).trim();
    if (req.body.role) target.role = String(req.body.role).trim();
    if (req.body.password) target.password = String(req.body.password);
    if (req.body.status) target.status = String(req.body.status);
    if (req.body.toggleEdit) {
        const set = new Set(target.permissions || []);
        if (set.has('edit')) set.delete('edit');
        else set.add('edit');
        target.permissions = Array.from(set);
    }
    logAction(req.body.actor, 'Users', `Updated user ${target.username}`);
    await saveStore();
    res.json({ success: true, user: sanitizeUser(target) });
});

app.post('/api/users/delete', async (req, res) => {
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Permission denied.' });
    }
    const idx = (erpData.users || []).findIndex((x) => x.id === req.body.userId);
    if (idx < 0) return res.status(404).json({ success: false, message: 'User not found.' });
    if (String(erpData.users[idx].username).toLowerCase() === 'aarif') {
        return res.status(400).json({ success: false, message: 'Primary Super Admin cannot be deleted.' });
    }
    const removed = erpData.users.splice(idx, 1)[0];
    logAction(req.body.actor, 'Users', `Deleted user ${removed.username}`);
    await saveStore();
    res.json({ success: true, deleted: removed.username });
});

app.post('/api/bme/save', async (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ success: false, message: 'Equipment name required.' });
    const rec = {
        bmeId: b.bmeId || `BME-P-${Date.now().toString().slice(-4)}`,
        name: String(b.name).trim(),
        serialNo: String(b.serialNo || '').trim(),
        portableMode: b.portableMode || 'Portable / Handheld',
        location: String(b.location || '').trim(),
        status: b.status || 'Operational',
        calDueDate: b.calDueDate || '',
        batteryOk: b.batteryOk || 'Yes',
        notes: String(b.notes || '').trim(),
        updatedAt: nowIST(),
        updatedBy: b.actor || 'Staff'
    };
    const idx = (erpData.bmePortable || []).findIndex((x) => x.bmeId === rec.bmeId);
    if (idx >= 0) erpData.bmePortable[idx] = rec;
    else erpData.bmePortable.unshift(rec);
    logAction(b.actor, 'BME Portable', `Saved ${rec.bmeId} (${rec.name})`);
    await saveStore();
    res.json({ success: true, bme: rec });
});

app.post('/api/financials/save', async (req, res) => {
    const b = req.body || {};
    const amt = r2(b.amount || 0);
    if (!b.head || amt <= 0) {
        return res.status(400).json({ success: false, message: 'Account head and amount > 0 required.' });
    }
    const entry = {
        finId: `FIN-${Date.now().toString().slice(-5)}`,
        date: b.date || todayISO(),
        type: b.type === 'Expense' ? 'Expense' : 'Income',
        category: b.category || 'General Hospital',
        head: String(b.head).trim(),
        mode: b.mode || 'Cash',
        amount: amt,
        remarks: String(b.remarks || '').trim(),
        by: b.actor || 'Staff'
    };
    erpData.financialEntries.unshift(entry);
    logAction(b.actor, 'Financials', `${entry.type} ${amt} - ${entry.head}`);
    await saveStore();
    res.json({ success: true, entry });
});

app.post('/api/patients/register', async (req, res) => {
    const b = req.body || {};
    if (!b.name || !/^\d{10}$/.test(String(b.contact || '').trim())) {
        return res.status(400).json({ success: false, message: 'Name and 10-digit mobile number required.' });
    }
    const uhid = getNextUHID();
    incUHID();
    const patient = {
        uhid,
        name: String(b.name).trim(),
        patientType: b.patientType || 'Normal',
        age: Number(b.age || 0),
        gender: b.gender || 'Male',
        contact: String(b.contact).trim(),
        doctor: String(b.doctor || '').trim(),
        diagnosis: String(b.diagnosis || '').trim(),
        rxText: String(b.rxText || '').trim(),
        date: b.date || todayISO(),
        dateTime: nowIST()
    };
    erpData.patients.unshift(patient);
    logAction(b.actor, 'Patients', `Registered ${patient.name} (${uhid})`);
    await saveStore();
    res.json({ success: true, patient });
});

app.post('/api/ipd/admit', async (req, res) => {
    const b = req.body || {};
    if (!b.patientName || !b.ward) {
        return res.status(400).json({ success: false, message: 'Patient name and ward required.' });
    }
    const adm = {
        ipdNo: `IPD-${Date.now().toString().slice(-4)}`,
        uhid: b.uhid || getNextUHID(),
        patientName: String(b.patientName).trim(),
        patientType: b.patientType || 'Normal',
        ward: String(b.ward).trim(),
        doctor: String(b.doctor || '').trim(),
        admitDate: b.admitDate || todayISO(),
        dischargeDate: '',
        status: 'Admitted',
        services: Array.isArray(b.services) ? b.services : []
    };
    erpData.ipdAdmissions.unshift(adm);
    const wardBase = adm.ward.split(' - ')[0];
    const w = (erpData.wards || []).find((x) => x.wardName === wardBase);
    if (w) w.occupiedBeds = Number(w.occupiedBeds || 0) + 1;
    logAction(b.actor, 'IPD', `Admitted ${adm.patientName} (${adm.ipdNo})`);
    await saveStore();
    res.json({ success: true, admission: adm });
});

app.post('/api/ipd/add-service', async (req, res) => {
    const adm = (erpData.ipdAdmissions || []).find((x) => x.ipdNo === req.body.ipdNo && x.status === 'Admitted');
    if (!adm) return res.status(404).json({ success: false, message: 'Admitted patient not found.' });
    const qty = Math.max(0, Number(req.body.qty || 0));
    const rate = r2(req.body.rate || 0);
    const srv = {
        id: `SRV-${Date.now().toString().slice(-5)}`,
        name: String(req.body.name || 'IPD Service').trim(),
        qty,
        rate,
        amount: r2(qty * rate),
        addedAt: nowIST()
    };
    adm.services = adm.services || [];
    adm.services.push(srv);
    logAction(req.body.actor, 'IPD', `Added service ${srv.name} to ${adm.ipdNo}`);
    await saveStore();
    res.json({ success: true, admission: adm, service: srv });
});

app.post('/api/ipd/bill-or-discharge', async (req, res) => {
    const adm = (erpData.ipdAdmissions || []).find((x) => x.ipdNo === req.body.ipdNo);
    if (!adm) return res.status(404).json({ success: false, message: 'IPD record not found.' });
    const mode = req.body.mode;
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

    if (mode === 'PROVISIONAL') {
        const provBill = Object.assign({
            billNo: `PROV-${Date.now().toString().slice(-5)}`,
            billType: 'IPD Provisional',
            ipdNo: adm.ipdNo,
            date: todayISO(),
            dateTime: nowIST(),
            uhid: adm.uhid,
            patientName: adm.patientName,
            doctor: adm.doctor,
            payType: req.body.payType || 'Pending',
            createdBy: req.body.actor || 'Staff',
            editHistory: []
        }, calc);
        logAction(req.body.actor, 'IPD Provisional', `Generated provisional bill ${provBill.billNo}`);
        await saveStore();
        return res.json({ success: true, mode, bill: provBill, admission: adm });
    }

    const finalBill = Object.assign({
        billNo: `FIN-${Date.now().toString().slice(-5)}`,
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
        const wardBase = String(adm.ward || '').split(' - ')[0];
        const w = (erpData.wards || []).find((x) => x.wardName === wardBase);
        if (w) w.occupiedBeds = Math.max(0, Number(w.occupiedBeds || 0) - 1);
    }
    adm.status = 'Discharged';
    adm.dischargeDate = todayISO();
    adm.finalBillNo = finalBill.billNo;

    logAction(req.body.actor, 'IPD Discharge', `Discharged ${adm.patientName} (${adm.ipdNo})`);
    await saveStore();
    res.json({ success: true, mode, bill: finalBill, admission: adm });
});

app.post('/api/bills/create', async (req, res) => {
    const b = req.body || {};
    if (!b.patientName) return res.status(400).json({ success: false, message: 'Patient name required.' });
    const calc = recalcBill(b);
    const bill = Object.assign({
        billNo: `BL-${Date.now().toString().slice(-6)}`,
        billType: b.billType || 'Hospital',
        date: b.date || todayISO(),
        dateTime: nowIST(),
        uhid: b.uhid || '-',
        patientName: String(b.patientName).trim(),
        doctor: b.doctor || '',
        payType: b.payType || 'Cash',
        createdBy: b.actor || 'Staff',
        editHistory: []
    }, calc);
    erpData.bills.unshift(bill);

    (bill.items || []).forEach((it, idx) => {
        if (it.cancelled) return;
        if (it.module === 'LAB') {
            erpData.laboratory.unshift({
                testId: `LAB-${Date.now().toString().slice(-4)}-${idx}`,
                billNo: bill.billNo,
                date: bill.date,
                uhid: bill.uhid,
                patientName: bill.patientName,
                testName: it.name,
                sampleCollectedAt: nowInputDT(),
                reportDoneAt: '',
                doctorName: '',
                verifiedBy: '',
                verified: false,
                status: 'Pending',
                parameters: [{ name: it.name, value: '', unit: '', refRange: '' }],
                remarks: ''
            });
        } else if (it.module === 'RADIOLOGY') {
            erpData.radiology.unshift({
                radId: `RAD-${Date.now().toString().slice(-4)}-${idx}`,
                billNo: bill.billNo,
                date: bill.date,
                uhid: bill.uhid,
                patientName: bill.patientName,
                modality: it.modality || 'X-Ray / USG',
                testName: it.name,
                sampleCollectedAt: nowInputDT(),
                reportDoneAt: '',
                doctorName: '',
                verifiedBy: '',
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
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Edit permission required.' });
    }
    const idx = (erpData.bills || []).findIndex((x) => x.billNo === req.body.billNo);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Bill not found.' });

    const oldBill = erpData.bills[idx];
    const calc = recalcBill({
        items: req.body.items || oldBill.items,
        adjustAmount: req.body.adjustAmount !== undefined ? req.body.adjustAmount : oldBill.adjustAmount,
        refundAmount: req.body.refundAmount !== undefined ? req.body.refundAmount : oldBill.refundAmount,
        paidAmount: req.body.paidAmount !== undefined ? req.body.paidAmount : oldBill.paidAmount
    });

    const historyEntry = {
        editedAt: nowIST(),
        editedBy: req.body.actor,
        reason: req.body.reason || 'Bill updated',
        prevNetFee: oldBill.netFee,
        newNetFee: calc.netFee,
        prevPaid: oldBill.paidAmount,
        newPaid: calc.paidAmount,
        prevRefund: oldBill.refundAmount || 0,
        newRefund: calc.refundAmount
    };

    erpData.bills[idx] = Object.assign({}, oldBill, {
        payType: req.body.payType || oldBill.payType
    }, calc, {
        editHistory: [historyEntry].concat(oldBill.editHistory || [])
    });

    logAction(req.body.actor, 'Billing Edit', `Edited ${oldBill.billNo}`);
    await saveStore();
    res.json({ success: true, bill: erpData.bills[idx] });
});

app.post('/api/bills/delete', async (req, res) => {
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Edit permission required.' });
    }
    const idx = (erpData.bills || []).findIndex((x) => x.billNo === req.body.billNo);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Bill not found.' });
    const removed = erpData.bills.splice(idx, 1)[0];
    logAction(req.body.actor, 'Billing Delete', `Deleted bill ${removed.billNo}`);
    await saveStore();
    res.json({ success: true, deletedBillNo: removed.billNo });
});

// Pharmacy Sale (Single entry per batch + post-entry edit support)
app.post('/api/pharmacy/sale/create', async (req, res) => {
    const b = req.body || {};
    const medName = String(b.medicineName || '').trim();
    const batch = String(b.batch || '').trim();
    if (!medName || !batch) {
        return res.status(400).json({ success: false, message: 'Medicine name and Batch number required.' });
    }
    const invoiceNo = String(b.invoiceNo || `PH-${Date.now().toString().slice(-6)}`).trim();
    const qty = Math.max(0, Number(b.qty || 0));
    const rate = r2(b.rate || 0);
    const mrp = r2(b.mrp !== undefined ? b.mrp : rate);
    const costPrice = r2(b.costPrice !== undefined ? b.costPrice : 0);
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

    const row = {
        saleId: existingIdx >= 0 ? erpData.pharmacySales[existingIdx].saleId : `PHS-${Date.now().toString().slice(-5)}`,
        invoiceNo,
        date: todayISO(),
        dateTime: nowIST(),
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

    if (existingIdx >= 0) {
        erpData.pharmacySales[existingIdx] = row;
    } else {
        erpData.pharmacySales.unshift(row);
    }

    logAction(b.actor, 'Pharmacy Sale', `${existingIdx >= 0 ? 'Updated' : 'Created'} ${invoiceNo} Batch ${batch}`);
    await saveStore();
    res.json({ success: true, sale: row });
});

app.post('/api/pharmacy/sale/edit', async (req, res) => {
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Edit permission required.' });
    }
    const row = (erpData.pharmacySales || []).find((x) => x.saleId === req.body.saleId);
    if (!row) return res.status(404).json({ success: false, message: 'Sale entry not found.' });

    if (req.body.qty !== undefined) row.qty = Math.max(0, Number(req.body.qty || 0));
    if (req.body.discPct !== undefined) row.discPct = r2(req.body.discPct || 0);
    if (req.body.mrp !== undefined) row.mrp = r2(req.body.mrp || 0);
    if (req.body.costPrice !== undefined) row.costPrice = r2(req.body.costPrice || 0);
    if (req.body.rate !== undefined) row.rate = r2(req.body.rate || 0);
    if (req.body.payMode !== undefined) row.payMode = req.body.payMode;

    const gross = r2(row.qty * row.rate);
    const discAmt = r2((gross * row.discPct) / 100);
    const taxable = r2(Math.max(0, gross - discAmt));
    const gstAmt = r2((taxable * (row.gstPct || 0)) / 100);
    row.netAmount = r2(taxable + gstAmt);
    if (req.body.paidAmount !== undefined) {
        row.paidAmount = r2(Math.max(0, Number(req.body.paidAmount || 0)));
    } else if (row.payMode !== 'Credit') {
        row.paidAmount = row.netAmount;
    }
    row.dueAmount = r2(Math.max(0, row.netAmount - row.paidAmount));

    logAction(req.body.actor, 'Pharmacy Sale Edit', `Edited ${row.invoiceNo} (${row.batch})`);
    await saveStore();
    res.json({ success: true, sale: row });
});

// Isolated Sale Return (Invoice-locked partial return)
app.post('/api/pharmacy/return/create', async (req, res) => {
    const b = req.body || {};
    const inv = String(b.invoiceNo || '').trim();
    const batch = String(b.batch || '').trim();
    const retQty = Math.max(0, Number(b.returnQty || 0));
    if (!inv || !batch || retQty <= 0) {
        return res.status(400).json({ success: false, message: 'Valid Invoice No, Batch and Return Qty > 0 required.' });
    }

    const saleRow = (erpData.pharmacySales || []).find(
        (x) => String(x.invoiceNo).toLowerCase() === inv.toLowerCase() && String(x.batch).toLowerCase() === batch.toLowerCase()
    );
    if (!saleRow) {
        return res.status(404).json({ success: false, message: 'Invoice + Batch not found in Pharmacy Sales.' });
    }

    const maxReturnable = Math.max(0, Number(saleRow.qty || 0) - Number(saleRow.returnedQty || 0));
    if (retQty > maxReturnable) {
        return res.status(400).json({ success: false, message: `Max returnable qty for this invoice/batch is ${maxReturnable}.` });
    }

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
        refundMode: b.refundMode || saleRow.payMode || 'Cash',
        date: todayISO(),
        dateTime: nowIST(),
        by: b.actor || 'Staff'
    };

    erpData.pharmacyReturns.unshift(retRec);
    logAction(b.actor, 'Pharmacy Return', `Returned ${retQty} of ${saleRow.medicineName} (${saleRow.invoiceNo})`);
    await saveStore();
    res.json({ success: true, returnRecord: retRec });
});

app.post('/api/lab/save', async (req, res) => {
    const b = req.body || {};
    const existing = (erpData.laboratory || []).find((x) => x.testId === b.testId);
    if (existing && !canEdit(b.actor)) {
        return res.status(403).json({ success: false, message: 'Edit permission required.' });
    }
    const row = {
        testId: b.testId || `LAB-${Date.now().toString().slice(-4)}`,
        billNo: b.billNo || (existing ? existing.billNo : ''),
        date: b.date || (existing ? existing.date : todayISO()),
        uhid: b.uhid || (existing ? existing.uhid : '-'),
        patientName: b.patientName || (existing ? existing.patientName : '-'),
        testName: b.testName || (existing ? existing.testName : 'Lab Test'),
        sampleCollectedAt: b.sampleCollectedAt || (existing ? existing.sampleCollectedAt : nowInputDT()),
        reportDoneAt: b.reportDoneAt || (b.verify ? nowInputDT() : (existing ? existing.reportDoneAt : '')),
        doctorName: b.doctorName || (existing ? existing.doctorName : ''),
        verifiedBy: b.verify ? (b.doctorName || b.actor || 'Doctor') : (existing ? existing.verifiedBy : ''),
        verified: b.verify !== undefined ? Boolean(b.verify) : Boolean(existing && existing.verified),
        status: b.verify ? 'Verified' : (b.status || 'Reported'),
        parameters: Array.isArray(b.parameters) ? b.parameters : (existing ? existing.parameters : []),
        remarks: b.remarks !== undefined ? b.remarks : (existing ? existing.remarks : '')
    };
    if (existing) Object.assign(existing, row);
    else erpData.laboratory.unshift(row);
    logAction(b.actor, 'Laboratory', `Saved Lab ${row.testId}`);
    await saveStore();
    res.json({ success: true, report: existing || row });
});

app.post('/api/radiology/save', async (req, res) => {
    const b = req.body || {};
    const existing = (erpData.radiology || []).find((x) => x.radId === b.radId);
    if (existing && !canEdit(b.actor)) {
        return res.status(403).json({ success: false, message: 'Edit permission required.' });
    }
    const row = {
        radId: b.radId || `RAD-${Date.now().toString().slice(-4)}`,
        billNo: b.billNo || (existing ? existing.billNo : ''),
        date: b.date || (existing ? existing.date : todayISO()),
        uhid: b.uhid || (existing ? existing.uhid : '-'),
        patientName: b.patientName || (existing ? existing.patientName : '-'),
        modality: b.modality || (existing ? existing.modality : 'X-Ray'),
        testName: b.testName || (existing ? existing.testName : 'Radiology Study'),
        sampleCollectedAt: b.sampleCollectedAt || (existing ? existing.sampleCollectedAt : nowInputDT()),
        reportDoneAt: b.reportDoneAt || (b.verify ? nowInputDT() : (existing ? existing.reportDoneAt : '')),
        doctorName: b.doctorName || (existing ? existing.doctorName : ''),
        verifiedBy: b.verify ? (b.doctorName || b.actor || 'Doctor') : (existing ? existing.verifiedBy : ''),
        verified: b.verify !== undefined ? Boolean(b.verify) : Boolean(existing && existing.verified),
        status: b.verify ? 'Verified' : (b.status || 'Reported'),
        findings: b.findings !== undefined ? b.findings : (existing ? existing.findings : ''),
        impression: b.impression !== undefined ? b.impression : (existing ? existing.impression : '')
    };
    if (existing) Object.assign(existing, row);
    else erpData.radiology.unshift(row);
    logAction(b.actor, 'Radiology', `Saved Radiology ${row.radId}`);
    await saveStore();
    res.json({ success: true, report: existing || row });
});

app.post('/api/pharmacy/audit/save', async (req, res) => {
    if (!canEdit(req.body.actor)) {
        return res.status(403).json({ success: false, message: 'Edit permission required.' });
    }
    const b = req.body || {};
    const sysQty = Number(b.systemQty || 0);
    const physQty = Number(b.physicalQty || 0);
    const rate = r2(b.rate || 0);
    const diffQty = b.diffQty !== '' && b.diffQty !== undefined ? Number(b.diffQty) : (physQty - sysQty);
    const valueDiff = b.valueDiff !== '' && b.valueDiff !== undefined ? r2(b.valueDiff) : r2(diffQty * rate);

    const rec = {
        auditId: b.auditId || `AUD-${Date.now().toString().slice(-4)}`,
        date: b.date || todayISO(),
        itemCode: b.itemCode || '-',
        itemName: b.itemName || 'Medicine',
        batch: b.batch || '-',
        systemQty: sysQty,
        physicalQty: physQty,
        diffQty,
        rate,
        valueDiff,
        status: b.status || (diffQty === 0 ? 'Matched' : 'Adjusted'),
        notes: b.notes || '',
        updatedBy: req.body.actor
    };
    const idx = (erpData.pharmacyAudits || []).findIndex((x) => x.auditId === rec.auditId);
    if (idx >= 0) erpData.pharmacyAudits[idx] = rec;
    else erpData.pharmacyAudits.unshift(rec);

    if (b.syncStock) {
        const st = (erpData.pharmacyStock || []).find((s) => s.itemName === rec.itemName && s.batch === rec.batch);
        if (st) {
            st.qty = physQty;
            if (rate > 0) st.rate = rate;
        }
    }
    logAction(req.body.actor, 'Pharmacy Audit', `Saved audit ${rec.auditId}`);
    await saveStore();
    res.json({ success: true, audit: rec });
});

// ==================== FRONTEND HTML ====================

const HTML = [
'<!DOCTYPE html>',
'<html lang="en">',
'<head>',
'  <meta charset="UTF-8" />',
'  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
'  <title>AR HIMS — Hospital & Clinical Suite</title>',
'  <link rel="icon" href="data:," />',
'  <style>',
'    * { box-sizing: border-box; margin: 0; padding: 0; font-family: "Segoe UI", system-ui, sans-serif; }',
'    body { min-height: 100vh; color: #0f172a; font-size: 13px; background-color: #061b12; background-image: radial-gradient(circle at 12% 18%, rgba(34, 197, 94, 0.34), transparent 42%), radial-gradient(circle at 88% 82%, rgba(16, 185, 129, 0.32), transparent 46%); }',
'    #loginWrap { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }',
'    .login-box { width: 840px; max-width: 96vw; border-radius: 28px; overflow: hidden; display: grid; grid-template-columns: 0.92fr 1.08fr; background: rgba(248, 253, 250, 0.96); box-shadow: 0 28px 70px rgba(0, 0, 0, 0.55); }',
'    .left-panel { background: linear-gradient(155deg, #052e16 0%, #14532d 60%, #065f46 100%); color: #fff; padding: 34px 28px; display: flex; flex-direction: column; justify-content: space-between; }',
'    .badge { width: 72px; height: 72px; border-radius: 20px; display: flex; align-items: center; justify-content: center; font-size: 26px; font-weight: 900; color: #bbf7d0; background: rgba(255,255,255,0.14); border: 2px solid rgba(134, 239, 172, 0.65); margin-bottom: 14px; }',
'    .left-panel h1 { font-size: 32px; font-weight: 900; line-height: 1.05; }',
'    .left-panel h1 span { display: block; font-size: 14px; letter-spacing: 2.5px; color: #86efac; margin-top: 6px; }',
'    .left-panel p { margin-top: 12px; font-size: 13px; line-height: 1.5; color: #dcfce7; }',
'    .right-panel { padding: 36px 34px; display: flex; flex-direction: column; justify-content: center; }',
'    .right-panel h2 { font-size: 26px; font-weight: 900; color: #052e16; margin-bottom: 18px; }',
'    .fld { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }',
'    .fld label { font-size: 11px; font-weight: 800; text-transform: uppercase; color: #1e293b; }',
'    .fld input, .fld select, .fld textarea { width: 100%; padding: 8px 11px; border: 1.5px solid #94a3b8; border-radius: 10px; font-size: 12.5px; font-weight: 700; color: #052e16; background: #fff; outline: none; }',
'    .fld input:focus, .fld select:focus { border-color: #15803d; }',
'    .btn-main { width: 100%; padding: 13px; border: none; border-radius: 12px; cursor: pointer; background: linear-gradient(135deg, #16a34a, #065f46); color: #fff; font-size: 15px; font-weight: 900; }',
'    .err-msg { min-height: 20px; margin-top: 10px; font-size: 13px; font-weight: 800; color: #b91c1c; }',
'    #appWrap { display: none; min-height: 100vh; }',
'    .side { width: 235px; background: #052e16; color: #fff; padding: 14px 10px; display: flex; flex-direction: column; gap: 5px; flex-shrink: 0; }',
'    .side h3 { color: #86efac; font-size: 18px; font-weight: 900; padding: 6px 10px 12px; border-bottom: 1px solid rgba(255,255,255,0.2); }',
'    .nav-btn { width: 100%; text-align: left; padding: 9px 12px; border: none; border-radius: 10px; background: transparent; color: #f0fdf4; font-weight: 700; font-size: 12.5px; cursor: pointer; }',
'    .nav-btn:hover, .nav-btn.active { background: rgba(34, 197, 94, 0.32); color: #fff; }',
'    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }',
'    .top { background: rgba(248, 253, 250, 0.95); padding: 10px 16px; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; font-weight: 700; border-bottom: 1px solid #cbd5e1; }',
'    .work { padding: 14px; display: flex; flex-direction: column; gap: 14px; }',
'    .grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }',
'    .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }',
'    .grid2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }',
'    .stat { background: rgba(248, 253, 250, 0.95); border-radius: 16px; padding: 14px; box-shadow: 0 8px 20px rgba(0,0,0,0.15); }',
'    .stat small { font-size: 11px; font-weight: 800; color: #334155; text-transform: uppercase; }',
'    .stat strong { display: block; font-size: 19px; font-weight: 900; color: #052e16; margin-top: 4px; }',
'    .panel { background: rgba(248, 253, 250, 0.95); border-radius: 16px; padding: 14px; box-shadow: 0 8px 20px rgba(0,0,0,0.15); margin-bottom: 12px; }',
'    .panel h3 { font-size: 14px; font-weight: 900; color: #052e16; margin-bottom: 10px; }',
'    .tbl-wrap { overflow-x: auto; background: #fff; border-radius: 10px; border: 1px solid #cbd5e1; }',
'    table { width: 100%; border-collapse: collapse; font-size: 12px; }',
'    th { background: #dcfce7; color: #052e16; font-weight: 800; padding: 7px 8px; text-align: left; }',
'    td { padding: 6px 8px; border-bottom: 1px solid #e2e8f0; font-weight: 600; }',
'    .btn { padding: 6px 10px; border: none; border-radius: 8px; font-weight: 800; font-size: 11.5px; cursor: pointer; }',
'    .btn-g { background: #15803d; color: #fff; }',
'    .btn-r { background: #dc2626; color: #fff; }',
'    .btn-w { background: #d97706; color: #fff; }',
'    .btn-b { background: #0369a1; color: #fff; }',
'    .btn-o { background: #fff; color: #0f172a; border: 1px solid #94a3b8; }',
'    .toast { position: fixed; right: 16px; bottom: 16px; background: #052e16; color: #fff; padding: 10px 16px; border-radius: 10px; font-weight: 700; display: none; z-index: 9999; }',
'    @media (max-width: 820px) { .login-box { grid-template-columns: 1fr; } #appWrap { flex-direction: column; } .side { width: 100%; } .grid4, .grid3, .grid2 { grid-template-columns: 1fr; } }',
'  </style>',
'</head>',
'<body>',
'  <div id="loginWrap">',
'    <div class="login-box">',
'      <div class="left-panel">',
'        <div>',
'          <div class="badge">AR</div>',
'          <h1>AR HIMS<span>HOSPITAL & CLINICAL SUITE</span></h1>',
'          <p>Complete 0-start hospital, pharmacy, lab, radiology, BME portable, financial, audit & RBAC suite.</p>',
'        </div>',
'        <div style="font-size:12px;color:#bbf7d0;font-weight:700;">AR Healthcare System • Enterprise Edition</div>',
'      </div>',
'      <div class="right-panel">',
'        <h2>Sign In to AR HIMS</h2>',
'        <form id="loginForm">',
'          <div class="fld"><label for="uInp">Username</label><input id="uInp" type="text" placeholder="Enter username" autocomplete="off" required /></div>',
'          <div class="fld"><label for="pInp">Password</label><input id="pInp" type="password" placeholder="Enter password" autocomplete="new-password" required /></div>',
'          <button class="btn-main" type="submit">Login</button>',
'        </form>',
'        <div class="err-msg" id="errBox"></div>',
'      </div>',
'    </div>',
'  </div>',
'  <div id="appWrap">',
'    <aside class="side">',
'      <h3>AR HIMS</h3>',
'      <button class="nav-btn active" data-tab="dash">Dashboard & Sales</button>',
'      <button class="nav-btn" data-tab="pat">Patients & IPD</button>',
'      <button class="nav-btn" data-tab="bill">Hospital Billing</button>',
'      <button class="nav-btn" data-tab="pharm">Pharmacy & Return</button>',
'      <button class="nav-btn" data-tab="diag">Lab & Radiology</button>',
'      <button class="nav-btn" data-tab="bme">BME Portable</button>',
'      <button class="nav-btn" data-tab="fin">Financials</button>',
'      <button class="nav-btn" data-tab="aud">Pharmacy Audit</button>',
'      <button class="nav-btn" data-tab="usr">Users & Audit Log</button>',
'    </aside>',
'    <div class="main">',
'      <header class="top">',
'        <div><span id="whoTxt">User</span> • <span id="dbTxt"></span></div>',
'        <div style="display:flex;gap:8px;flex-wrap:wrap;">',
'          <button class="btn btn-b" id="expJsonBtn" type="button">Export Backup JSON</button>',
'          <button class="btn btn-w" id="resetZeroBtn" type="button">Reset All to 0</button>',
'          <button class="btn btn-o" id="refBtn" type="button">Refresh</button>',
'          <button class="btn btn-r" id="outBtn" type="button">Logout</button>',
'        </div>',
'      </header>',
'      <div class="work">',
'        <section id="tab-dash" class="tab">',
'          <div class="grid4">',
'            <div class="stat"><small>Total Sales</small><strong id="sSales">₹ 0.00</strong></div>',
'            <div class="stat"><small>Total Paid</small><strong id="sPaid">₹ 0.00</strong></div>',
'            <div class="stat"><small>Total Due</small><strong id="sDue">₹ 0.00</strong></div>',
'            <div class="stat"><small>Total Refund / Return</small><strong id="sRef">₹ 0.00</strong></div>',
'          </div>',
'          <div class="grid4" style="margin-top:10px;">',
'            <div class="stat"><small>Registered Patients</small><strong id="sPat">0</strong></div>',
'            <div class="stat"><small>IPD Admitted</small><strong id="sIpd">0</strong></div>',
'            <div class="stat"><small>Lab & Rad Reports</small><strong id="sDiag">0</strong></div>',
'            <div class="stat"><small>BME Portable Units</small><strong id="sBme">0</strong></div>',
'          </div>',
'          <div class="panel" style="margin-top:12px;"><h3>Sales & Billing Ledger</h3><div class="tbl-wrap"><table><thead><tr><th>Date</th><th>Bill No</th><th>Patient</th><th>Mode</th><th>Net</th><th>Paid</th><th>Due</th><th>Action</th></tr></thead><tbody id="billsBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-pat" class="tab" style="display:none;">',
'          <div class="panel"><h3>Patient Registration</h3><div class="grid4"><div class="fld"><label>Name *</label><input id="pName" /></div><div class="fld"><label>Mobile (10-digit) *</label><input id="pMob" maxlength="10" /></div><div class="fld"><label>Age</label><input id="pAge" type="number" min="0" /></div><div class="fld"><label>Doctor</label><input id="pDoc" /></div></div><div class="grid2"><div class="fld"><label>Diagnosis</label><input id="pDiag" /></div><div class="fld"><label>Prescription / Notes</label><input id="pRx" /></div></div><button class="btn btn-g" id="savePatBtn" type="button">Save Patient</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>UHID</th><th>Name</th><th>Mobile</th><th>Age</th><th>Doctor</th></tr></thead><tbody id="patBody"></tbody></table></div></div>',
'          <div class="panel"><h3>IPD Admission & Discharge</h3><div class="grid4"><div class="fld"><label>UHID</label><input id="iUhid" /></div><div class="fld"><label>Patient Name *</label><input id="iName" /></div><div class="fld"><label>Ward *</label><input id="iWard" /></div><div class="fld"><label>Doctor</label><input id="iDoc" /></div></div><button class="btn btn-g" id="saveIpdBtn" type="button">Admit Patient</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>IPD No</th><th>UHID</th><th>Patient</th><th>Ward</th><th>Status</th><th>Action</th></tr></thead><tbody id="ipdBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-bill" class="tab" style="display:none;">',
'          <div class="panel"><h3>Hospital / OPD / Lab / Rad Bill</h3><div class="grid4"><div class="fld"><label>Patient Name *</label><input id="bPat" /></div><div class="fld"><label>UHID</label><input id="bUhid" /></div><div class="fld"><label>Module</label><select id="bMod"><option value="HOSPITAL">HOSPITAL</option><option value="LAB">LAB</option><option value="RADIOLOGY">RADIOLOGY</option></select></div><div class="fld"><label>Service / Test Name *</label><input id="bItem" /></div></div><div class="grid4"><div class="fld"><label>Qty</label><input id="bQty" type="number" min="0" /></div><div class="fld"><label>Rate</label><input id="bRate" type="number" min="0" /></div><div class="fld"><label>Discount %</label><input id="bDisc" type="number" min="0" /></div><div class="fld"><label>GST %</label><input id="bGst" type="number" min="0" /></div></div><div class="grid3"><div class="fld"><label>Paid Amount</label><input id="bPaid" type="number" min="0" /></div><div class="fld"><label>Refund Amount</label><input id="bRef" type="number" min="0" /></div><div class="fld"><label>Payment Mode</label><select id="bMode"><option>Cash</option><option>UPI / QR</option><option>Card</option><option>Credit</option></select></div></div><button class="btn btn-g" id="saveBillBtn" type="button">Create Bill</button></div>',
'        </section>',
'        <section id="tab-pharm" class="tab" style="display:none;">',
'          <div class="panel"><h3>Pharmacy Sale (Single Batch Entry)</h3><div class="grid4"><div class="fld"><label>Invoice No</label><input id="phInv" /></div><div class="fld"><label>Patient Name</label><input id="phPat" /></div><div class="fld"><label>Medicine Name *</label><input id="phMed" /></div><div class="fld"><label>Batch No *</label><input id="phBatch" /></div></div><div class="grid4"><div class="fld"><label>Qty</label><input id="phQty" type="number" min="0" /></div><div class="fld"><label>Sale Rate</label><input id="phRate" type="number" min="0" /></div><div class="fld"><label>MRP</label><input id="phMrp" type="number" min="0" /></div><div class="fld"><label>Cost Price</label><input id="phCost" type="number" min="0" /></div></div><div class="grid3"><div class="fld"><label>Discount %</label><input id="phDisc" type="number" min="0" /></div><div class="fld"><label>Paid Amount</label><input id="phPaid" type="number" min="0" /></div><div class="fld"><label>Payment Mode</label><select id="phMode"><option>Cash</option><option>UPI / QR</option><option>Card</option><option>Credit</option></select></div></div><button class="btn btn-g" id="savePhSaleBtn" type="button">Save Pharmacy Sale</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>Invoice</th><th>Batch</th><th>Medicine</th><th>Qty</th><th>Ret Qty</th><th>Net</th><th>Paid</th><th>Due</th><th>Mode</th></tr></thead><tbody id="phSaleBody"></tbody></table></div></div>',
'          <div class="panel"><h3>Isolated Sale Return (Invoice & Batch Locked)</h3><div class="grid4"><div class="fld"><label>Invoice No *</label><input id="retInv" /></div><div class="fld"><label>Batch No *</label><input id="retBatch" /></div><div class="fld"><label>Return Qty *</label><input id="retQty" type="number" min="0" /></div><div class="fld"><label>Refund Mode</label><select id="retMode"><option>Cash</option><option>UPI / QR</option><option>Card</option><option>Credit</option></select></div></div><button class="btn btn-w" id="savePhRetBtn" type="button">Process Sale Return</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>Return ID</th><th>Invoice</th><th>Batch</th><th>Medicine</th><th>Ret Qty</th><th>Refund Amt</th><th>Mode</th></tr></thead><tbody id="phRetBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-diag" class="tab" style="display:none;">',
'          <div class="panel"><h3>Laboratory Report</h3><div class="grid4"><div class="fld"><label>UHID</label><input id="lUhid" /></div><div class="fld"><label>Patient *</label><input id="lPat" /></div><div class="fld"><label>Test *</label><input id="lTest" /></div><div class="fld"><label>Doctor</label><input id="lDoc" /></div></div><div class="fld"><label>Remarks</label><input id="lRem" /></div><button class="btn btn-g" id="saveLabBtn" type="button">Save Lab Report</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>ID</th><th>UHID</th><th>Patient</th><th>Test</th><th>Status</th></tr></thead><tbody id="labBody"></tbody></table></div></div>',
'          <div class="panel"><h3>Radiology Report</h3><div class="grid4"><div class="fld"><label>UHID</label><input id="rUhid" /></div><div class="fld"><label>Patient *</label><input id="rPat" /></div><div class="fld"><label>Study *</label><input id="rTest" /></div><div class="fld"><label>Modality</label><input id="rMod" /></div></div><div class="fld"><label>Impression</label><input id="rImp" /></div><button class="btn btn-g" id="saveRadBtn" type="button">Save Radiology Report</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>ID</th><th>UHID</th><th>Patient</th><th>Study</th><th>Impression</th></tr></thead><tbody id="radBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-bme" class="tab" style="display:none;">',
'          <div class="panel"><h3>BME Portable Equipment</h3><div class="grid4"><div class="fld"><label>Name *</label><input id="bmeName" /></div><div class="fld"><label>Serial</label><input id="bmeSer" /></div><div class="fld"><label>Location</label><input id="bmeLoc" /></div><div class="fld"><label>Status</label><select id="bmeStat"><option>Operational</option><option>In Calibration</option><option>Breakdown</option></select></div></div><button class="btn btn-g" id="saveBmeBtn" type="button">Save BME</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>ID</th><th>Equipment</th><th>Serial</th><th>Location</th><th>Status</th></tr></thead><tbody id="bmeBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-fin" class="tab" style="display:none;">',
'          <div class="panel"><h3>Financial Ledger</h3><div class="grid4"><div class="fld"><label>Type</label><select id="finType"><option>Income</option><option>Expense</option></select></div><div class="fld"><label>Head *</label><input id="finHead" /></div><div class="fld"><label>Amount *</label><input id="finAmt" type="number" min="0" /></div><div class="fld"><label>Mode</label><select id="finMode"><option>Cash</option><option>UPI / QR</option><option>Card</option></select></div></div><button class="btn btn-g" id="saveFinBtn" type="button">Save Entry</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>ID</th><th>Date</th><th>Type</th><th>Head</th><th>Mode</th><th>Amount</th></tr></thead><tbody id="finBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-aud" class="tab" style="display:none;">',
'          <div class="panel"><h3>Pharmacy Stock Audit</h3><div class="grid4"><div class="fld"><label>Medicine *</label><input id="aMed" /></div><div class="fld"><label>Batch</label><input id="aBatch" /></div><div class="fld"><label>System Qty</label><input id="aSys" type="number" min="0" /></div><div class="fld"><label>Physical Qty</label><input id="aPhys" type="number" min="0" /></div></div><button class="btn btn-g" id="saveAudBtn" type="button">Save Audit</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>ID</th><th>Medicine</th><th>Batch</th><th>Sys</th><th>Phys</th><th>Diff</th></tr></thead><tbody id="audBody"></tbody></table></div></div>',
'        </section>',
'        <section id="tab-usr" class="tab" style="display:none;">',
'          <div class="panel"><h3>Create User</h3><div class="grid4"><div class="fld"><label>Full Name *</label><input id="uFull" /></div><div class="fld"><label>Username *</label><input id="uLogin" /></div><div class="fld"><label>Password *</label><input id="uPwd" /></div><div class="fld"><label>Role</label><select id="uRole"><option>Staff</option><option>Admin</option><option>Super Admin</option></select></div></div><button class="btn btn-g" id="saveUsrBtn" type="button">Create User</button><div class="tbl-wrap" style="margin-top:10px;"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody id="usrBody"></tbody></table></div></div>',
'          <div class="panel"><h3>Audit Log</h3><div class="tbl-wrap"><table><thead><tr><th>Time</th><th>User</th><th>Module</th><th>Action</th></tr></thead><tbody id="logBody"></tbody></table></div></div>',
'        </section>',
'      </div>',
'    </div>',
'  </div>',
'  <div class="toast" id="toastBox"></div>',
'  <script>',
'  (function () {',
'    var ME = null;',
'    var DATA = null;',
'    function notify(msg) { var el = document.getElementById("toastBox"); el.textContent = msg; el.style.display = "block"; clearTimeout(window._tmr); window._tmr = setTimeout(function () { el.style.display = "none"; }, 2600); }',
'    function esc(v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }',
'    function actorName() { return ME ? ME.username : "Aarif"; }',
'    function enterApp(u) { ME = u; sessionStorage.setItem("ar_user", JSON.stringify(u)); document.getElementById("loginWrap").style.display = "none"; document.getElementById("appWrap").style.display = "flex"; document.getElementById("whoTxt").textContent = u.name + " (" + u.role + ")"; loadData(); }',
'    function doLogout() { sessionStorage.removeItem("ar_user"); ME = null; document.getElementById("uInp").value = ""; document.getElementById("pInp").value = ""; document.getElementById("errBox").textContent = ""; document.getElementById("appWrap").style.display = "none"; document.getElementById("loginWrap").style.display = "flex"; }',
'    document.getElementById("loginForm").addEventListener("submit", async function (e) {',
'      e.preventDefault();',
'      var errEl = document.getElementById("errBox"); errEl.textContent = "";',
'      var u = document.getElementById("uInp").value.trim();',
'      var p = document.getElementById("pInp").value;',
'      try {',
'        var r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: p }) });',
'        var j = await r.json();',
'        if (j && j.success && j.user) { enterApp(j.user); } else { errEl.textContent = (j && j.message) ? j.message : "Invalid Username or Password."; }',
'      } catch (err) { errEl.textContent = "Network error: " + err.message; }',
'    });',
'    document.getElementById("outBtn").addEventListener("click", doLogout);',
'    document.getElementById("refBtn").addEventListener("click", function () { loadData(); });',
'    document.getElementById("expJsonBtn").addEventListener("click", function () {',
'      var blob = new Blob([JSON.stringify(DATA || {}, null, 2)], { type: "application/json" });',
'      var url = URL.createObjectURL(blob); var a = document.createElement("a"); a.href = url; a.download = "arhims-backup.json"; a.click(); URL.revokeObjectURL(url);',
'    });',
'    document.getElementById("resetZeroBtn").addEventListener("click", async function () {',
'      if (!confirm("Reset all operational records to 0?")) return;',
'      var r = await fetch("/api/reset-zero", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { notify("All records reset to 0"); loadData(); } else { notify(j.message || "Error"); }',
'    });',
'    document.querySelectorAll(".nav-btn").forEach(function (btn) {',
'      btn.addEventListener("click", function () {',
'        var name = btn.getAttribute("data-tab");',
'        document.querySelectorAll(".tab").forEach(function (el) { el.style.display = "none"; });',
'        document.getElementById("tab-" + name).style.display = "block";',
'        document.querySelectorAll(".nav-btn").forEach(function (b) { b.classList.remove("active"); });',
'        btn.classList.add("active");',
'      });',
'    });',
'    async function loadData() {',
'      try {',
'        var r = await fetch("/api/bootstrap"); var j = await r.json(); if (!j || !j.success) return;',
'        DATA = j.erpData || {}; var st = j.stats || {};',
'        document.getElementById("dbTxt").textContent = j.dbMode || "";',
'        document.getElementById("sSales").textContent = "₹ " + Number(st.totalSales || 0).toFixed(2);',
'        document.getElementById("sPaid").textContent = "₹ " + Number(st.totalPaid || 0).toFixed(2);',
'        document.getElementById("sDue").textContent = "₹ " + Number(st.totalDue || 0).toFixed(2);',
'        document.getElementById("sRef").textContent = "₹ " + Number(st.totalRefund || 0).toFixed(2);',
'        document.getElementById("sPat").textContent = String(st.patientsCount || 0);',
'        document.getElementById("sIpd").textContent = String(st.admittedCount || 0);',
'        document.getElementById("sDiag").textContent = String(Number(st.labCount || 0) + Number(st.radCount || 0));',
'        document.getElementById("sBme").textContent = String(st.bmeCount || 0);',
'        document.getElementById("billsBody").innerHTML = (DATA.bills || []).map(function (b) { return "<tr><td>" + esc(b.date) + "</td><td><b>" + esc(b.billNo) + "</b></td><td>" + esc(b.patientName) + "</td><td>" + esc(b.payType) + "</td><td>₹" + Number(b.netFee || 0).toFixed(2) + "</td><td>₹" + Number(b.paidAmount || 0).toFixed(2) + "</td><td>₹" + Number(b.dueAmount || 0).toFixed(2) + "</td><td><button class=\\"btn btn-r\\" onclick=\\"delBill(\'" + esc(b.billNo) + "\')\\">Del</button></td></tr>"; }).join("");',
'        document.getElementById("patBody").innerHTML = (DATA.patients || []).map(function (p) { return "<tr><td><b>" + esc(p.uhid) + "</b></td><td>" + esc(p.name) + "</td><td>" + esc(p.contact) + "</td><td>" + esc(p.age) + "</td><td>" + esc(p.doctor) + "</td></tr>"; }).join("");',
'        document.getElementById("ipdBody").innerHTML = (DATA.ipdAdmissions || []).map(function (a) { var act = a.status === "Admitted" ? "<button class=\\"btn btn-w\\" onclick=\\"dischargeIpd(\'" + esc(a.ipdNo) + "\')\\">Discharge</button>" : "-"; return "<tr><td><b>" + esc(a.ipdNo) + "</b></td><td>" + esc(a.uhid) + "</td><td>" + esc(a.patientName) + "</td><td>" + esc(a.ward) + "</td><td>" + esc(a.status) + "</td><td>" + act + "</td></tr>"; }).join("");',
'        document.getElementById("phSaleBody").innerHTML = (DATA.pharmacySales || []).map(function (x) { return "<tr><td><b>" + esc(x.invoiceNo) + "</b></td><td>" + esc(x.batch) + "</td><td>" + esc(x.medicineName) + "</td><td>" + Number(x.qty || 0) + "</td><td>" + Number(x.returnedQty || 0) + "</td><td>₹" + Number(x.netAmount || 0).toFixed(2) + "</td><td>₹" + Number(x.paidAmount || 0).toFixed(2) + "</td><td>₹" + Number(x.dueAmount || 0).toFixed(2) + "</td><td>" + esc(x.payMode) + "</td></tr>"; }).join("");',
'        document.getElementById("phRetBody").innerHTML = (DATA.pharmacyReturns || []).map(function (x) { return "<tr><td><b>" + esc(x.returnId) + "</b></td><td>" + esc(x.invoiceNo) + "</td><td>" + esc(x.batch) + "</td><td>" + esc(x.medicineName) + "</td><td>" + Number(x.returnQty || 0) + "</td><td>₹" + Number(x.returnAmount || 0).toFixed(2) + "</td><td>" + esc(x.refundMode) + "</td></tr>"; }).join("");',
'        document.getElementById("labBody").innerHTML = (DATA.laboratory || []).map(function (l) { return "<tr><td><b>" + esc(l.testId) + "</b></td><td>" + esc(l.uhid) + "</td><td>" + esc(l.patientName) + "</td><td>" + esc(l.testName) + "</td><td>" + esc(l.status) + "</td></tr>"; }).join("");',
'        document.getElementById("radBody").innerHTML = (DATA.radiology || []).map(function (rd) { return "<tr><td><b>" + esc(rd.radId) + "</b></td><td>" + esc(rd.uhid) + "</td><td>" + esc(rd.patientName) + "</td><td>" + esc(rd.testName) + "</td><td>" + esc(rd.impression) + "</td></tr>"; }).join("");',
'        document.getElementById("bmeBody").innerHTML = (DATA.bmePortable || []).map(function (m) { return "<tr><td><b>" + esc(m.bmeId) + "</b></td><td>" + esc(m.name) + "</td><td>" + esc(m.serialNo) + "</td><td>" + esc(m.location) + "</td><td>" + esc(m.status) + "</td></tr>"; }).join("");',
'        document.getElementById("finBody").innerHTML = (DATA.financialEntries || []).map(function (f) { return "<tr><td><b>" + esc(f.finId) + "</b></td><td>" + esc(f.date) + "</td><td>" + esc(f.type) + "</td><td>" + esc(f.head) + "</td><td>" + esc(f.mode) + "</td><td>₹" + Number(f.amount || 0).toFixed(2) + "</td></tr>"; }).join("");',
'        document.getElementById("audBody").innerHTML = (DATA.pharmacyAudits || []).map(function (a) { return "<tr><td><b>" + esc(a.auditId) + "</b></td><td>" + esc(a.itemName) + "</td><td>" + esc(a.batch) + "</td><td>" + Number(a.systemQty || 0) + "</td><td>" + Number(a.physicalQty || 0) + "</td><td>" + Number(a.diffQty || 0) + "</td></tr>"; }).join("");',
'        document.getElementById("usrBody").innerHTML = (DATA.users || []).map(function (u) { var del = String(u.username).toLowerCase() === "aarif" ? "-" : "<button class=\\"btn btn-r\\" onclick=\\"delUser(\'" + esc(u.id) + "\')\\">Del</button>"; return "<tr><td>" + esc(u.name) + "</td><td><b>" + esc(u.username) + "</b></td><td>" + esc(u.role) + "</td><td>" + esc(u.status || "Active") + "</td><td>" + del + "</td></tr>"; }).join("");',
'        document.getElementById("logBody").innerHTML = (DATA.auditLogs || []).slice(0, 60).map(function (lg) { return "<tr><td>" + esc(lg.time) + "</td><td><b>" + esc(lg.user) + "</b></td><td>" + esc(lg.module) + "</td><td>" + esc(lg.action) + "</td></tr>"; }).join("");',
'      } catch (err) {}',
'    }',
'    window.delBill = async function (billNo) { if (!confirm("Delete bill " + billNo + "?")) return; var r = await fetch("/api/bills/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ billNo: billNo, actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("Bill deleted"); loadData(); } else notify(j.message || "Error"); };',
'    window.dischargeIpd = async function (ipdNo) { if (!confirm("Discharge IPD " + ipdNo + "?")) return; var r = await fetch("/api/ipd/bill-or-discharge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ipdNo: ipdNo, mode: "FINAL", actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("IPD discharged"); loadData(); } else notify(j.message || "Error"); };',
'    window.delUser = async function (userId) { if (!confirm("Delete this user?")) return; var r = await fetch("/api/users/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: userId, actor: actorName() }) }); var j = await r.json(); if (j.success) { notify("User deleted"); loadData(); } else notify(j.message || "Error"); };',
'    document.getElementById("savePatBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/patients/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: document.getElementById("pName").value, contact: document.getElementById("pMob").value, age: Number(document.getElementById("pAge").value || 0), doctor: document.getElementById("pDoc").value, diagnosis: document.getElementById("pDiag").value, rxText: document.getElementById("pRx").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["pName", "pMob", "pAge", "pDoc", "pDiag", "pRx"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Patient saved: " + j.patient.uhid); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveIpdBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/ipd/admit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("iUhid").value, patientName: document.getElementById("iName").value, ward: document.getElementById("iWard").value, doctor: document.getElementById("iDoc").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["iUhid", "iName", "iWard", "iDoc"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("IPD admitted: " + j.admission.ipdNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveBillBtn").addEventListener("click", async function () {',
'      var q = Number(document.getElementById("bQty").value || 0); var rt = Number(document.getElementById("bRate").value || 0); var dc = Number(document.getElementById("bDisc").value || 0); var gs = Number(document.getElementById("bGst").value || 0); var pd = Number(document.getElementById("bPaid").value || 0); var rf = Number(document.getElementById("bRef").value || 0);',
'      var r = await fetch("/api/bills/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ patientName: document.getElementById("bPat").value, uhid: document.getElementById("bUhid").value, payType: document.getElementById("bMode").value, paidAmount: pd, refundAmount: rf, items: [{ module: document.getElementById("bMod").value, name: document.getElementById("bItem").value || "Service", qty: q, rate: rt, discPct: dc, gstPct: gs }], actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["bPat", "bUhid", "bItem", "bQty", "bRate", "bDisc", "bGst", "bPaid", "bRef"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Bill saved: " + j.bill.billNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("savePhSaleBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/sale/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invoiceNo: document.getElementById("phInv").value, patientName: document.getElementById("phPat").value, medicineName: document.getElementById("phMed").value, batch: document.getElementById("phBatch").value, qty: Number(document.getElementById("phQty").value || 0), rate: Number(document.getElementById("phRate").value || 0), mrp: Number(document.getElementById("phMrp").value || 0), costPrice: Number(document.getElementById("phCost").value || 0), discPct: Number(document.getElementById("phDisc").value || 0), paidAmount: Number(document.getElementById("phPaid").value || 0), payMode: document.getElementById("phMode").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["phInv", "phPat", "phMed", "phBatch", "phQty", "phRate", "phMrp", "phCost", "phDisc", "phPaid"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Pharmacy sale saved: " + j.sale.invoiceNo); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("savePhRetBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/return/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invoiceNo: document.getElementById("retInv").value, batch: document.getElementById("retBatch").value, returnQty: Number(document.getElementById("retQty").value || 0), refundMode: document.getElementById("retMode").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["retInv", "retBatch", "retQty"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Return processed: " + j.returnRecord.returnId); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveLabBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/lab/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("lUhid").value, patientName: document.getElementById("lPat").value, testName: document.getElementById("lTest").value, doctorName: document.getElementById("lDoc").value, remarks: document.getElementById("lRem").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["lUhid", "lPat", "lTest", "lDoc", "lRem"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Lab report saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveRadBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/radiology/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uhid: document.getElementById("rUhid").value, patientName: document.getElementById("rPat").value, testName: document.getElementById("rTest").value, modality: document.getElementById("rMod").value, impression: document.getElementById("rImp").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["rUhid", "rPat", "rTest", "rMod", "rImp"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Radiology report saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveBmeBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/bme/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: document.getElementById("bmeName").value, serialNo: document.getElementById("bmeSer").value, location: document.getElementById("bmeLoc").value, status: document.getElementById("bmeStat").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["bmeName", "bmeSer", "bmeLoc"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("BME saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveFinBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/financials/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: document.getElementById("finType").value, head: document.getElementById("finHead").value, amount: Number(document.getElementById("finAmt").value || 0), mode: document.getElementById("finMode").value, actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["finHead", "finAmt"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Financial entry saved"); loadData(); } else notify(j.message || "Error");',
'    });',
'    document.getElementById("saveAudBtn").addEventListener("click", async function () {',
'      var r = await fetch("/api/pharmacy/audit/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemName: document.getElementById("aMed").value, batch: document.getElementById("aBatch").value, systemQty: Number(document.getElementById("aSys").value || 0), physicalQty: Number(document.getElementById("aPhys").value || 0), actor: actorName() }) });',
'      var j = await r.json(); if (j.success) { ["aMed", "aBatch", "aSys", "aPhys"].forEach(function (id) { document.getElementById(id).value = ""; }); notify("Audit saved"); loadData(); } else notify(j.message || "Error");',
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