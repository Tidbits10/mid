const express = require('express');
const session = require('express-session');
const sqlite3 = require('sqlite3').verbose();
const QRCode = require('qrcode');
const path = require('path');

const app = express();
const db = new sqlite3.Database('./sso_system.db');

app.set('view engine', 'ejs');
app.use(express.urlencoded({ extended: true }));
app.use(express.json()); // Required for the scanner API
app.use(session({ secret: 'pup-san-pedro-secret', resave: false, saveUninitialized: true }));

// --- FINAL DATABASE SCHEMA ---
db.serialize(() => {
    db.run("CREATE TABLE IF NOT EXISTS mock_sis (student_number TEXT PRIMARY KEY, name TEXT)");
    db.run("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, student_number TEXT, username TEXT, password TEXT, role TEXT)");
    // Added qr_text to store the exact string for the scanner
    db.run("CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY, user_id INTEGER, type TEXT, reason TEXT, status TEXT, qr_image TEXT, qr_text TEXT)");
    // New Appointments Table for Queue Management
    db.run("CREATE TABLE IF NOT EXISTS appointments (id INTEGER PRIMARY KEY, user_id INTEGER, date TEXT, time TEXT, queue_number TEXT, status TEXT)");
    
    db.get("SELECT count(*) as count FROM mock_sis", (err, row) => {
        if (row.count === 0) {
            db.run("INSERT INTO mock_sis (student_number, name) VALUES ('2023-0001-SP', 'Juan Dela Cruz')");
            db.run("INSERT INTO mock_sis (student_number, name) VALUES ('2023-0002-SP', 'Maria Clara')");
            db.run("INSERT INTO users (username, password, role) VALUES ('admin', 'admin123', 'admin')");
        }
    });
});

// --- AUTH ROUTES ---
app.get('/', (req, res) => res.render('login', { error: null }));
app.post('/login', (req, res) => {
    const { username, password } = req.body;
    db.get("SELECT * FROM users WHERE username = ? AND password = ?", [username, password], (err, user) => {
        if (user) {
            req.session.userId = user.id;
            req.session.role = user.role;
            if (user.role === 'admin') return res.redirect('/admin');
            if (user.role === 'student') return res.redirect('/student');
        } else {
            res.render('login', { error: 'Invalid username or password' });
        }
    });
});

app.get('/register', (req, res) => res.render('register', { error: null, success: null }));
app.post('/register', (req, res) => {
    const { student_number, username, password } = req.body;
    db.get("SELECT * FROM mock_sis WHERE student_number = ?", [student_number], (err, sisRecord) => {
        if (!sisRecord) return res.render('register', { error: 'Student Number not found in SIS.', success: null });
        db.get("SELECT * FROM users WHERE student_number = ?", [student_number], (err, existingUser) => {
            if (existingUser) return res.render('register', { error: 'Account already exists.', success: null });
            db.run("INSERT INTO users (student_number, username, password, role) VALUES (?, ?, ?, 'student')", 
                [student_number, username, password], () => {
                res.render('register', { error: null, success: 'Account created! You can now login.' });
            });
        });
    });
});

// --- STUDENT ROUTES ---
app.get('/student', (req, res) => {
    if (req.session.role !== 'student') return res.redirect('/');
    db.all("SELECT * FROM requests WHERE user_id = ?", [req.session.userId], (err, requests) => {
        db.all("SELECT * FROM appointments WHERE user_id = ?", [req.session.userId], (err, appointments) => {
            const notifications = requests.filter(r => r.status === 'Ready to Claim');
            res.render('student', { requests, notifications, appointments });
        });
    });
});

app.post('/student/request', (req, res) => {
    if (req.session.role !== 'student') return res.redirect('/');
    db.run("INSERT INTO requests (user_id, type, reason, status) VALUES (?, ?, ?, 'Pending')", 
        [req.session.userId, req.body.type, req.body.reason], () => res.redirect('/student'));
});

// New: Book Queue Appointment
app.post('/student/appointment', (req, res) => {
    if (req.session.role !== 'student') return res.redirect('/');
    const queueNumber = `Q-${Math.floor(100 + Math.random() * 900)}`; // Generate random queue like Q-452
    db.run("INSERT INTO appointments (user_id, date, time, queue_number, status) VALUES (?, ?, ?, ?, 'Scheduled')", 
        [req.session.userId, req.body.date, req.body.time, queueNumber], () => res.redirect('/student'));
});

// --- ADMIN ROUTES ---
app.get('/admin', (req, res) => {
    if (req.session.role !== 'admin') return res.redirect('/');
    db.all(`SELECT requests.*, users.student_number FROM requests JOIN users ON requests.user_id = users.id`, [], (err, requests) => {
        db.all(`SELECT appointments.*, users.student_number FROM appointments JOIN users ON appointments.user_id = users.id`, [], (err, queue) => {
            const stats = {
                total: requests.length,
                pending: requests.filter(r => r.status === 'Pending').length,
                approved: requests.filter(r => r.status === 'Approved').length,
                ready: requests.filter(r => r.status === 'Ready to Claim').length
            };
            res.render('admin', { requests, stats, queue });
        });
    });
});

// Approve & Gen QR
app.post('/admin/approve/:id', async (req, res) => {
    if (req.session.role !== 'admin') return res.redirect('/');
    const qrString = `PUP-SP-VERIFIED-REQ-${req.params.id}-${Date.now()}`; // The hidden text
    const qrImage = await QRCode.toDataURL(qrString); // The visual image
    db.run("UPDATE requests SET status = 'Approved', qr_image = ?, qr_text = ? WHERE id = ?", 
        [qrImage, qrString, req.params.id], () => res.redirect('/admin'));
});

app.post('/admin/claim/:id', (req, res) => {
    if (req.session.role !== 'admin') return res.redirect('/');
    db.run("UPDATE requests SET status = 'Ready to Claim' WHERE id = ?", [req.params.id], () => res.redirect('/admin'));
});

// New: Serve Queue Ticket
app.post('/admin/serve-queue/:id', (req, res) => {
    if (req.session.role !== 'admin') return res.redirect('/');
    db.run("UPDATE appointments SET status = 'Completed' WHERE id = ?", [req.params.id], () => res.redirect('/admin'));
});

// --- SCANNER MODULE ---
app.get('/admin/scanner', (req, res) => {
    if (req.session.role !== 'admin') return res.redirect('/');
    res.render('scanner');
});

// API endpoint that the scanner talks to
app.post('/api/verify', (req, res) => {
    const { qr_text } = req.body;
    db.get(`SELECT requests.*, users.student_number FROM requests JOIN users ON requests.user_id = users.id WHERE qr_text = ?`, 
    [qr_text], (err, request) => {
        if (request) {
            res.json({ success: true, request });
        } else {
            res.json({ success: false, message: "WARNING: Document Not Found or Forged!" });
        }
    });
});

app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/'); });

app.listen(3000, () => console.log('SSO System complete and running on http://localhost:3000'));