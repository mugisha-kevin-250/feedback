// server.js - Updated to handle frontend serving correctly
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const path = require('path');
const { body, validationResult, param, query } = require('express-validator');
const rateLimit = require('express-rate-limit');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const crypto = require('crypto');
const stream = require('stream');
const dns = require('dns').promises;
const net = require('net');

const app = express();
app.set('trust proxy', 1);

const FALLBACK_DATA_FILE = path.join(__dirname, 'fallback-data.json');

function loadFallbackDataFromFile() {
    try {
        if (fs.existsSync(FALLBACK_DATA_FILE)) {
            const data = fs.readFileSync(FALLBACK_DATA_FILE, 'utf8');
            const parsed = JSON.parse(data);
            return parsed;
        }
    } catch (err) {
        console.error('Failed to load fallback data from file:', err);
    }
    return null;
}

function saveFallbackDataToFile() {
    try {
        if (fallbackData) {
            fs.writeFileSync(FALLBACK_DATA_FILE, JSON.stringify(fallbackData, null, 2));
        }
    } catch (err) {
        console.error('Failed to save fallback data to file:', err);
    }
}

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'local-development-only-change-me');
if (!JWT_SECRET) throw new Error('JWT_SECRET must be configured in Render environment variables.');
const JWT_EXPIRY = '7d';

// =============================================
// MIDDLEWARE
// =============================================
app.use(cors({
    origin: [
        'https://customer-feedback-rev1.onrender.com',
        'https://tablevoice.netlify.app',
        /https:\/\/.*\.netlify\.app/,
        /https:\/\/.*\.pages\.dev/,
        /https:\/\/.*\.cloudflarepages\.com/,
        'http://localhost:3000',
        'http://localhost:10000'
    ],
    credentials: true
}));
app.use(express.json({ limit: '12mb' }));
// Always revalidate the HTML shell and service worker so normal reloads
// cannot keep an older app version after a deployment.
app.use((req, res, next) => {
    const pathname = (req.path || '').toLowerCase();
    if (pathname === '/' || pathname.endsWith('.html') || pathname === '/service-worker.js') {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    next();
});
app.use(express.static(path.join(__dirname)));

// Rate limiting
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: { error: 'Too many requests, please try again later.' },
});
app.use('/api/', limiter);

// =============================================
// MONGODB CONNECTION
// =============================================
let isMongoConnected = false;

function cleanMongoUri(uri) {
    if (!uri) return uri;
    let cleaned = uri.trim();
    const mongoPrefix = cleaned.match(/(mongodb(?:\+srv)?:\/\/.+)/);
    if (mongoPrefix) {
        cleaned = mongoPrefix[1].trim();
    }
    if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    if (cleaned.startsWith("'") && cleaned.endsWith("'")) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    return cleaned;
}

const rawMongoUri = process.env.MONGODB_URI;
const MONGODB_URI = cleanMongoUri(rawMongoUri);

if (!rawMongoUri) {
    console.error('========================================');
    console.error('❌ CRITICAL: MONGODB_URI is NOT SET');
    console.error('========================================');
    console.error('Set MONGODB_URI in your environment variables.');
    console.error('Example: mongodb+srv://user:pass@cluster.mongodb.net/dbname?retryWrites=true&w=majority');
    console.error('Falling back to in-memory mode...');
} else {
    console.log('========================================');
    console.log('🔌 MONGODB_URI detected:', MONGODB_URI.replace(/\/\/.*@/, '//***@'));
    console.log('========================================');
}

if (!MONGODB_URI && process.env.NODE_ENV === 'production') throw new Error('MONGODB_URI must be configured in Render. Refusing to start in temporary in-memory mode.');
const resolvedMongoUri = MONGODB_URI || 'mongodb://localhost:27017/serverate';

mongoose.connect(resolvedMongoUri, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
})
.then(() => {
    console.log('✅ MongoDB connected successfully');
    isMongoConnected = true;
    seedDatabase()
        .then(() => clearAveraMenuProductsOnce())
        .catch(err => console.error('Avera menu initialization failed:', err));
})
.catch(err => {
    console.error('❌ MongoDB connection error:', err.message);
    isMongoConnected = false;
    if (process.env.NODE_ENV === 'production') {
        console.error('Production MongoDB connection failed. Refusing to accept writes into temporary fallback storage.');
        process.exit(1);
        return;
    }
    console.log('💾 Using local in-memory fallback mode (development only)...');
    initializeFallbackData();
});

// Never accept production API writes until the persistent database is connected.
app.use('/api', (req, res, next) => {
    if (process.env.NODE_ENV === 'production' && !isMongoConnected) {
        return res.status(503).json({ error: 'Database is connecting or unavailable. Please retry shortly; no data was written.' });
    }
    next();
});

// =============================================
// FALLBACK DATA (in-memory)
// =============================================
let fallbackData = null;

function initializeFallbackData() {
    const savedData = loadFallbackDataFromFile();
    if (savedData) {
        fallbackData = savedData;
        console.log('✅ Fallback data loaded from file');
        return;
    }

    fallbackData = {
        managers: [
            { 
                id: 'm1', 
                name: 'Admin', 
                email: 'admin@serverate.com', 
                password_hash: bcrypt.hashSync('admin123', 10),
                created_at: new Date(),
                updated_at: new Date()
            }
        ],
        servers: [],
        menuCategories: [],
        menuProducts: [],
        menuOrders: [],
        questions: [
            { id: 'q1', text: 'How would you rate the food?', category: 'Food', type: 'star', options: [], required: true, active: true, display_order: 1, created_at: new Date(), updated_at: new Date() },
            { id: 'q2', text: 'How was the service?', category: 'Service', type: 'star', options: [], required: true, active: true, display_order: 2, created_at: new Date(), updated_at: new Date() },
            { id: 'q3', text: 'How clean was the restaurant?', category: 'Cleanliness', type: 'star', options: [], required: false, active: true, display_order: 3, created_at: new Date(), updated_at: new Date() },
            { id: 'q4', text: 'How was the waiting time?', category: 'Waiting', type: 'star', options: [], required: false, active: true, display_order: 4, created_at: new Date(), updated_at: new Date() },
            { id: 'q5', text: 'How was the atmosphere?', category: 'Atmosphere', type: 'star', options: [], required: false, active: true, display_order: 5, created_at: new Date(), updated_at: new Date() },
            { id: 'q7', text: 'What did you like most?', category: 'Feedback', type: 'multiple_choice', options: ['Food', 'Service', 'Atmosphere', 'Cleanliness', 'Price', 'Other'], required: false, active: true, display_order: 7, created_at: new Date(), updated_at: new Date() },
            { id: 'q8', text: 'Additional comments', category: 'Feedback', type: 'text', options: [], required: false, active: true, display_order: 8, created_at: new Date(), updated_at: new Date() },
            { id: 'q6', text: 'Will you return?', category: 'Recommendation', type: 'yes_no', options: [], required: true, active: true, display_order: 10, created_at: new Date(), updated_at: new Date() }
        ],
        feedback: [],
        feedbackAnswers: [],
        customers: [],
        settings: {
            restaurant_name: 'My Restaurant',
            description: 'Welcome to our restaurant!',
            include_server_rating: true,
            include_comment: true,
            updated_at: new Date()
        },
        idCounter: 100
    };
    
    console.log('✅ In-memory data initialized (clean slate - no demo data)');
}

// Local fallback storage is for development only. Production must use persistent MongoDB exclusively.
if (process.env.NODE_ENV !== 'production') initializeFallbackData();

// =============================================
// SEED DATABASE (only if MongoDB is connected)
// =============================================
async function seedDatabase() {
    if (!isMongoConnected) return;
    
    try {
        const db = mongoose.connection.db;
        const collections = await db.listCollections().toArray();
        const collectionNames = collections.map(c => c.name);

        // Check if we have any managers
        if (!collectionNames.includes('managers')) {
            const hashedPassword = await bcrypt.hash('admin123', 10);
            await db.collection('managers').insertOne({
                name: 'Admin',
                email: 'admin@serverate.com',
                password_hash: hashedPassword,
                created_at: new Date(),
                updated_at: new Date()
            });
            console.log('✅ Default manager record created.');
        } else {
            const managerCount = await db.collection('managers').countDocuments();
            if (managerCount === 0) {
                const hashedPassword = await bcrypt.hash('admin123', 10);
                await db.collection('managers').insertOne({
                    name: 'Admin',
                    email: 'admin@serverate.com',
                    password_hash: hashedPassword,
                    created_at: new Date(),
                    updated_at: new Date()
                });
                console.log('✅ Default manager created: admin@serverate.com / admin123');
            }
        }

        // Check if we have any questions
        if (!collectionNames.includes('questions') || await db.collection('questions').countDocuments() === 0) {
            const defaultQuestions = [
                { text: 'How would you rate the food?', category: 'Food', type: 'star', options: [], required: true, active: true, display_order: 1 },
                { text: 'How was the service?', category: 'Service', type: 'star', options: [], required: true, active: true, display_order: 2 },
                { text: 'How clean was the restaurant?', category: 'Cleanliness', type: 'star', options: [], required: false, active: true, display_order: 3 },
                { text: 'How was the waiting time?', category: 'Waiting', type: 'star', options: [], required: false, active: true, display_order: 4 },
                { text: 'How was the atmosphere?', category: 'Atmosphere', type: 'star', options: [], required: false, active: true, display_order: 5 },
                { text: 'What did you like most?', category: 'Feedback', type: 'multiple_choice', options: ['Food', 'Service', 'Atmosphere', 'Cleanliness', 'Price', 'Other'], required: false, active: true, display_order: 7 },
                { text: 'Additional comments', category: 'Feedback', type: 'text', options: [], required: false, active: true, display_order: 8 },
                { text: 'Will you return?', category: 'Recommendation', type: 'yes_no', options: [], required: true, active: true, display_order: 10 }
            ];
            for (const q of defaultQuestions) {
                await db.collection('questions').insertOne({
                    ...q,
                    created_at: new Date(),
                    updated_at: new Date()
                });
            }
            console.log('✅ Default questions created');
        } else {
            const q6 = await db.collection('questions').findOne({ id: 'q6' });
            if (q6) {
                const updateFields = { updated_at: new Date() };
                if (q6.text === 'Would you recommend us?') {
                    updateFields.text = 'Will you return?';
                }
                if (q6.display_order !== 10) {
                    updateFields.display_order = 10;
                }
                if (Object.keys(updateFields).length > 1) {
                    await db.collection('questions').updateOne({ id: 'q6' }, { $set: updateFields });
                }
                await db.collection('questions').updateOne({ id: 'q7' }, { $set: { display_order: 7, updated_at: new Date() } });
                await db.collection('questions').updateOne({ id: 'q8' }, { $set: { display_order: 8, updated_at: new Date() } });
                console.log('✅ Question order updated: q6 moved to last');
            }
        }

        // Check if we have settings
        if (!collectionNames.includes('settings') || await db.collection('settings').countDocuments() === 0) {
            await db.collection('settings').insertOne({
                restaurant_name: 'My Restaurant',
                description: 'Welcome to our restaurant!',
                include_server_rating: true,
                include_comment: true,
                updated_at: new Date()
            });
            console.log('✅ Default settings created');
        }

    } catch (err) {
        console.error('Error seeding database:', err);
    }
}

// Clear the old starter/demo catalogue exactly once. Categories, menu orders,
// feedback, customers, accounts and restaurant settings are intentionally retained.
async function clearAveraMenuProductsOnce() {
    if (!isMongoConnected) return;
    const db = mongoose.connection.db;
    const migrations = db.collection('system_migrations');
    const migrationId = 'avera-empty-menu-2026-12';
    if (await migrations.findOne({ _id: migrationId })) {
        console.log('Avera menu reset already completed; existing products preserved.');
        return;
    }
    const result = await db.collection('menu_products').deleteMany({});
    await migrations.insertOne({ _id: migrationId, completed_at: new Date(), deleted_count: result.deletedCount || 0 });
    console.log('Avera starter menu cleared once:', result.deletedCount || 0, 'products removed.');
}

// =============================================
// AUTH MIDDLEWARE
// =============================================


// =============================================
// HELPER FUNCTIONS FOR FALLBACK
// =============================================
function generateId() {
    fallbackData.idCounter++;
    return 'id_' + fallbackData.idCounter;
}

// =============================================
// AUTH ROUTES
// =============================================

// Login
app.post('/api/auth/login', [
    body('email').isEmail().withMessage('Valid email required'),
    body('password').notEmpty().withMessage('Password required'),
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ error: errors.array()[0].msg });
    }

    const { email, password } = req.body;

    try {
        let user = null;
        let password_hash = null;

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            user = await db.collection('managers').findOne({ email });
            if (user) {
                password_hash = user.password_hash;
            } else {
                const managerCount = await db.collection('managers').countDocuments();
                if (managerCount === 0) {
                    const hashedPassword = await bcrypt.hash('admin123', 10);
                    await db.collection('managers').insertOne({
                        name: 'Admin',
                        email: 'admin@serverate.com',
                        password_hash: hashedPassword,
                        created_at: new Date(),
                        updated_at: new Date()
                    });
                    console.log('✅ Default manager record auto-created.');
                    if (email === 'admin@serverate.com') {
                        user = await db.collection('managers').findOne({ email });
                        password_hash = user.password_hash;
                    }
                }
            }
        } else {
            user = fallbackData.managers.find(m => m.email === email);
            if (user) password_hash = user.password_hash;
        }

        if (!user) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const valid = await bcrypt.compare(password, password_hash);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const token = jwt.sign(
            { id: user.id || user._id?.toString(), email: user.email, name: user.name },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRY }
        );

        res.json({
            token,
            user: {
                id: user.id || user._id,
                name: user.name,
                email: user.email,
            },
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ error: 'Login failed' });
    }
});

// Logout
app.post('/api/auth/logout',  (req, res) => {
    res.json({ success: true });
});

// Verify token
app.get('/api/auth/verify', authenticateToken, (req, res) => {
    res.json({ valid: true, user: req.user });
});

// Change administrator email and/or password. Current password is always required.
app.put('/api/auth/credentials', authenticateToken, [
    body('currentPassword').notEmpty().withMessage('Current password is required'),
    body('newEmail').optional({ checkFalsy: true }).isEmail().withMessage('Enter a valid new email'),
    body('newPassword').optional({ checkFalsy: true }).isLength({ min: 10 }).withMessage('New password must be at least 10 characters')
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });
    const { currentPassword, newEmail, newPassword } = req.body;
    if (!newEmail && !newPassword) return res.status(400).json({ error: 'Enter a new email or password.' });
    try {
        let manager = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const query = mongoose.Types.ObjectId.isValid(req.user.id) ? { _id: new mongoose.Types.ObjectId(req.user.id) } : { email: req.user.email };
            manager = await db.collection('managers').findOne(query);
            if (!manager) return res.status(404).json({ error: 'Administrator account not found.' });
            if (!(await bcrypt.compare(currentPassword, manager.password_hash))) return res.status(401).json({ error: 'Current password is incorrect.' });
            const updates = { updated_at: new Date() };
            if (newEmail) {
                const normalized = String(newEmail).trim().toLowerCase();
                const duplicate = await db.collection('managers').findOne({ email: normalized, _id: { $ne: manager._id } });
                if (duplicate) return res.status(409).json({ error: 'That email is already used by another administrator.' });
                updates.email = normalized;
            }
            if (newPassword) updates.password_hash = await bcrypt.hash(newPassword, 12);
            await db.collection('managers').updateOne({ _id: manager._id }, { $set: updates });
            manager = { ...manager, ...updates };
        } else if (process.env.NODE_ENV !== 'production' && fallbackData) {
            manager = fallbackData.managers.find(m => String(m.id || m._id) === String(req.user.id) || m.email === req.user.email);
            if (!manager || !(await bcrypt.compare(currentPassword, manager.password_hash))) return res.status(401).json({ error: 'Current password is incorrect.' });
            if (newEmail) {
                const normalized = String(newEmail).trim().toLowerCase();
                if (fallbackData.managers.some(m => m !== manager && m.email === normalized)) return res.status(409).json({ error: 'That email is already used by another administrator.' });
                manager.email = normalized;
            }
            if (newPassword) manager.password_hash = await bcrypt.hash(newPassword, 12);
            manager.updated_at = new Date(); saveFallbackDataToFile();
        } else return res.status(503).json({ error: 'Database unavailable. No changes were saved.' });
        const token = jwt.sign({ id: manager.id || manager._id?.toString(), email: manager.email, name: manager.name }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
        res.json({ success: true, token, user: { id: manager.id || manager._id, name: manager.name, email: manager.email } });
    } catch (err) {
        console.error('Credential update error:', err);
        res.status(500).json({ error: 'Failed to update administrator credentials.' });
    }
});

// Authentication middleware
function authenticateToken(req, res, next) {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];
    
    if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
    }
    
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            return res.status(403).json({ error: 'Invalid or expired token' });
        }
        req.user = user;
        next();
    });
}

// =============================================
// SERVER ROUTES
// =============================================

// Get all servers
app.get('/api/servers', authenticateToken, async (req, res) => {
    try {
        let servers = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            servers = await db.collection('servers').find().sort({ name: 1 }).toArray();
            
            const serverIds = servers.map(s => s._id);
            const feedbackStats = await db.collection('feedback').aggregate([
                { $match: { server_id: { $in: serverIds }, server_rating: { $ne: null } } },
                { $group: { 
                    _id: '$server_id', 
                    avgRating: { $avg: '$server_rating' }, 
                    reviewCount: { $sum: 1 } 
                }}
            ]).toArray();
            
            const statsMap = {};
            feedbackStats.forEach(f => {
                statsMap[f._id.toString()] = {
                    avgRating: f.avgRating ? Math.round(f.avgRating * 10) / 10 : 0,
                    reviewCount: f.reviewCount || 0
                };
            });
            
            servers = servers.map(s => ({
                id: s._id,
                name: s.name,
                status: s.status,
                avgRating: statsMap[s._id.toString()]?.avgRating || 0,
                reviewCount: statsMap[s._id.toString()]?.reviewCount || 0
            }));
        } else {
            servers = fallbackData.servers.map(s => {
                const serverFeedback = fallbackData.feedback.filter(f => f.server_id === s.id && f.server_rating !== null);
                const avgRating = serverFeedback.length > 0 
                    ? Math.round((serverFeedback.reduce((a, b) => a + (b.server_rating || 0), 0) / serverFeedback.length) * 10) / 10 
                    : 0;
                return {
                    id: s.id,
                    name: s.name,
                    status: s.status,
                    avgRating: avgRating,
                    reviewCount: serverFeedback.length
                };
            });
        }
        res.json(servers);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load servers' });
    }
});

// Get active servers (public - for customer kiosk)
app.get('/api/servers/active', async (req, res) => {
    try {
        let servers = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            servers = await db.collection('servers').find({ status: 'active' }).sort({ name: 1 }).toArray();
            
            const serverIds = servers.map(s => s._id);
            const feedbackStats = await db.collection('feedback').aggregate([
                { $match: { server_id: { $in: serverIds }, server_rating: { $ne: null } } },
                { $group: { 
                    _id: '$server_id', 
                    avgRating: { $avg: '$server_rating' }, 
                    reviewCount: { $sum: 1 } 
                }}
            ]).toArray();
            
            const statsMap = {};
            feedbackStats.forEach(f => {
                statsMap[f._id.toString()] = {
                    avgRating: f.avgRating ? Math.round(f.avgRating * 10) / 10 : 0,
                    reviewCount: f.reviewCount || 0
                };
            });
            
            servers = servers.map(s => ({
                id: s._id,
                name: s.name,
                status: s.status,
                avgRating: statsMap[s._id.toString()]?.avgRating || 0,
                reviewCount: statsMap[s._id.toString()]?.reviewCount || 0
            }));
        } else {
            servers = fallbackData.servers.filter(s => s.status === 'active').map(s => {
                const serverFeedback = fallbackData.feedback.filter(f => f.server_id === s.id && f.server_rating !== null);
                const avgRating = serverFeedback.length > 0 
                    ? Math.round((serverFeedback.reduce((a, b) => a + (b.server_rating || 0), 0) / serverFeedback.length) * 10) / 10 
                    : 0;
                return {
                    id: s.id,
                    name: s.name,
                    status: s.status,
                    avgRating: avgRating,
                    reviewCount: serverFeedback.length
                };
            });
        }
        res.json(servers);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load servers' });
    }
});

// Get active servers ranked by rating (public)
app.get('/api/servers/ranked', async (req, res) => {
    try {
        let servers = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            servers = await db.collection('servers').find({ status: 'active' }).sort({ name: 1 }).toArray();
            
            const serverIds = servers.map(s => s._id);
            const feedbackStats = await db.collection('feedback').aggregate([
                { $match: { server_id: { $in: serverIds }, server_rating: { $ne: null } } },
                { $group: { 
                    _id: '$server_id', 
                    avgRating: { $avg: '$server_rating' }, 
                    reviewCount: { $sum: 1 },
                    totalStars: { $sum: '$server_rating' }
                }}
            ]).toArray();
            
            const statsMap = {};
            feedbackStats.forEach(f => {
                statsMap[f._id.toString()] = {
                    avgRating: f.avgRating ? Math.round(f.avgRating * 10) / 10 : 0,
                    reviewCount: f.reviewCount || 0,
                    totalStars: f.totalStars || 0
                };
            });
            
            servers = servers.map(s => ({
                id: s._id,
                name: s.name,
                status: s.status,
                avgRating: statsMap[s._id.toString()]?.avgRating || 0,
                reviewCount: statsMap[s._id.toString()]?.reviewCount || 0,
                totalStars: statsMap[s._id.toString()]?.totalStars || 0
            }));
        } else {
            servers = fallbackData.servers.filter(s => s.status === 'active').map(s => {
                const serverFeedback = fallbackData.feedback.filter(f => f.server_id === s.id && f.server_rating !== null);
                const totalStars = serverFeedback.reduce((a, b) => a + (b.server_rating || 0), 0);
                const avgRating = serverFeedback.length > 0 
                    ? Math.round((totalStars / serverFeedback.length) * 10) / 10 
                    : 0;
                return {
                    id: s.id,
                    name: s.name,
                    status: s.status,
                    avgRating: avgRating,
                    reviewCount: serverFeedback.length,
                    totalStars: totalStars
                };
            });
        }
        
        servers.sort((a, b) => {
            const starsDiff = (b.totalStars || 0) - (a.totalStars || 0);
            if (starsDiff !== 0) return starsDiff;
            const avgDiff = (b.avgRating || 0) - (a.avgRating || 0);
            if (avgDiff !== 0) return avgDiff;
            return (b.reviewCount || 0) - (a.reviewCount || 0);
        });
        res.json(servers);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load ranked servers' });
    }
});

// Create server
app.post('/api/servers', authenticateToken, [
    body('name').notEmpty().withMessage('Server name required'),
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ error: errors.array()[0].msg });
    }

    const { name, status = 'active' } = req.body;

    try {
        let server = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const result = await db.collection('servers').insertOne({
                name,
                status,
                created_at: new Date(),
                updated_at: new Date()
            });
            server = {
                id: result.insertedId,
                name,
                status
            };
        } else {
            server = {
                id: generateId(),
                name,
                status,
                created_at: new Date(),
                updated_at: new Date()
            };
            fallbackData.servers.push(server);
            saveFallbackDataToFile();
        }
        res.status(201).json(server);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create server' });
    }
});

// Update server
app.put('/api/servers/:id', authenticateToken, async (req, res) => {
    const id = req.params.id;
    const { name, status } = req.body;

    try {
        let server = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const updateData = { updated_at: new Date() };
            if (name !== undefined) updateData.name = name;
            if (status !== undefined) updateData.status = status;

            const result = await db.collection('servers').findOneAndUpdate(
                { _id: new mongoose.Types.ObjectId(id) },
                { $set: updateData },
                { returnDocument: 'after' }
            );
            if (!result.value) {
                return res.status(404).json({ error: 'Server not found' });
            }
            server = {
                id: result.value._id,
                name: result.value.name,
                status: result.value.status
            };
        } else {
            const index = fallbackData.servers.findIndex(s => s.id === id);
            if (index === -1) {
                return res.status(404).json({ error: 'Server not found' });
            }
            if (name !== undefined) fallbackData.servers[index].name = name;
            if (status !== undefined) fallbackData.servers[index].status = status;
            fallbackData.servers[index].updated_at = new Date();
            server = fallbackData.servers[index];
            saveFallbackDataToFile();
        }
        res.json(server);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update server' });
    }
});

// Delete server
app.delete('/api/servers/:id', authenticateToken, async (req, res) => {
    const id = req.params.id;

    try {
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const result = await db.collection('servers').deleteOne({ _id: new mongoose.Types.ObjectId(id) });
            if (result.deletedCount === 0) {
                return res.status(404).json({ error: 'Server not found' });
            }
        } else {
            const index = fallbackData.servers.findIndex(s => s.id === id);
            if (index === -1) {
                return res.status(404).json({ error: 'Server not found' });
            }
            fallbackData.servers.splice(index, 1);
            saveFallbackDataToFile();
        }
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to delete server' });
    }
});

// =============================================
// QUESTION ROUTES
// =============================================

// Get all questions
app.get('/api/questions', authenticateToken, async (req, res) => {
    try {
        let questions = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            questions = await db.collection('questions').find().sort({ display_order: 1 }).toArray();
            questions = questions.map(q => ({
                id: q._id,
                text: q.text,
                category: q.category,
                type: q.type,
                options: q.options,
                required: q.required,
                active: q.active,
                display_order: q.display_order,
                created_at: q.created_at,
                updated_at: q.updated_at
            }));
        } else {
            questions = fallbackData.questions;
        }
        res.json(questions);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load questions' });
    }
});

// Get active questions (public)
app.get('/api/questions/active', async (req, res) => {
    try {
        let questions = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            questions = await db.collection('questions').find({ active: true }).sort({ display_order: 1 }).toArray();
            questions = questions.map(q => ({
                id: q._id,
                text: q.text,
                category: q.category,
                type: q.type,
                options: q.options,
                required: q.required,
                active: q.active,
                display_order: q.display_order,
                created_at: q.created_at,
                updated_at: q.updated_at
            }));
        } else {
            questions = fallbackData.questions.filter(q => q.active);
        }
        res.json(questions);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load questions' });
    }
});

// Create question
app.post('/api/questions', authenticateToken, [
    body('text').notEmpty().withMessage('Question text required'),
    body('type').isIn(['star', 'multiple_choice', 'yes_no', 'text']).withMessage('Invalid question type'),
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ error: errors.array()[0].msg });
    }

    const { text, category, type, options = [], required = true, active = true, displayOrder = 0 } = req.body;

    try {
        let question = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const result = await db.collection('questions').insertOne({
                text,
                category: category || 'General',
                type,
                options: type === 'multiple_choice' ? options : [],
                required,
                active,
                display_order: displayOrder || 0,
                created_at: new Date(),
                updated_at: new Date()
            });
            question = {
                id: result.insertedId,
                text,
                category: category || 'General',
                type,
                options: type === 'multiple_choice' ? options : [],
                required,
                active,
                display_order: displayOrder || 0
            };
        } else {
            question = {
                id: generateId(),
                text,
                category: category || 'General',
                type,
                options: type === 'multiple_choice' ? options : [],
                required,
                active,
                display_order: displayOrder || 0,
                created_at: new Date(),
                updated_at: new Date()
            };
            fallbackData.questions.push(question);
            saveFallbackDataToFile();
        }
        res.status(201).json(question);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create question' });
    }
});

// Update question
app.put('/api/questions/:id', authenticateToken, async (req, res) => {
    const id = req.params.id;
    const { text, category, type, options, required, active, displayOrder } = req.body;

    try {
        let question = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const updateData = { updated_at: new Date() };
            if (text !== undefined) updateData.text = text;
            if (category !== undefined) updateData.category = category || 'General';
            if (type !== undefined) updateData.type = type;
            if (options !== undefined) updateData.options = options || [];
            if (required !== undefined) updateData.required = required;
            if (active !== undefined) updateData.active = active;
            if (displayOrder !== undefined) updateData.display_order = displayOrder || 0;

            const result = await db.collection('questions').findOneAndUpdate(
                { _id: new mongoose.Types.ObjectId(id) },
                { $set: updateData },
                { returnDocument: 'after' }
            );
            if (!result.value) {
                return res.status(404).json({ error: 'Question not found' });
            }
            question = {
                id: result.value._id,
                text: result.value.text,
                category: result.value.category,
                type: result.value.type,
                options: result.value.options,
                required: result.value.required,
                active: result.value.active,
                display_order: result.value.display_order,
                created_at: result.value.created_at,
                updated_at: result.value.updated_at
            };
        } else {
            const index = fallbackData.questions.findIndex(q => q.id === id);
            if (index === -1) {
                return res.status(404).json({ error: 'Question not found' });
            }
            if (text !== undefined) fallbackData.questions[index].text = text;
            if (category !== undefined) fallbackData.questions[index].category = category || 'General';
            if (type !== undefined) fallbackData.questions[index].type = type;
            if (options !== undefined) fallbackData.questions[index].options = options || [];
            if (required !== undefined) fallbackData.questions[index].required = required;
            if (active !== undefined) fallbackData.questions[index].active = active;
            if (displayOrder !== undefined) fallbackData.questions[index].display_order = displayOrder || 0;
            fallbackData.questions[index].updated_at = new Date();
            question = fallbackData.questions[index];
            saveFallbackDataToFile();
        }
        res.json(question);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update question' });
    }
});

// Delete question
app.delete('/api/questions/:id', authenticateToken, async (req, res) => {
    const id = req.params.id;

    try {
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const answerCount = await db.collection('feedbackanswers').countDocuments({ question_id: id });
            if (answerCount > 0) {
                await db.collection('questions').updateOne(
                    { _id: new mongoose.Types.ObjectId(id) },
                    { $set: { active: false, updated_at: new Date() } }
                );
                return res.json({ success: true, message: 'Question deactivated due to existing answers' });
            }
            const result = await db.collection('questions').deleteOne({ _id: new mongoose.Types.ObjectId(id) });
            if (result.deletedCount === 0) {
                return res.status(404).json({ error: 'Question not found' });
            }
        } else {
            const answerCount = fallbackData.feedbackAnswers.filter(fa => fa.question_id === id).length;
            if (answerCount > 0) {
                const question = fallbackData.questions.find(q => q.id === id);
                if (question) {
                    question.active = false;
                    question.updated_at = new Date();
                }
                return res.json({ success: true, message: 'Question deactivated due to existing answers' });
            }
            const index = fallbackData.questions.findIndex(q => q.id === id);
            if (index === -1) {
                return res.status(404).json({ error: 'Question not found' });
            }
            fallbackData.questions.splice(index, 1);
            saveFallbackDataToFile();
        }
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to delete question' });
    }
});

// =============================================
// FEEDBACK ROUTES
// =============================================

// Submit feedback (public)
app.post('/api/feedback', async (req, res) => {
    const { serverId = null, answers = [], serverRating, comment, deviceInfo = {}, customerName, customerEmail, customerPhone, tableNumber } = req.body;

    try {
        // Customer QR feedback is not tied to a server. Restaurant devices can still assign one.
        let server = null;
        if (serverId) {
            if (isMongoConnected) {
                const db = mongoose.connection.db;
                if (!mongoose.Types.ObjectId.isValid(serverId)) return res.status(400).json({ error: 'Invalid server' });
                server = await db.collection('servers').findOne({ _id: new mongoose.Types.ObjectId(serverId), status: 'active' });
            } else {
                server = fallbackData.servers.find(s => s.id === serverId && s.status === 'active');
            }
            if (!server) return res.status(400).json({ error: 'Invalid or inactive server' });
        }

        // Calculate overall rating from answers
        let overallRating = null;
        let questionIds = answers.map(a => a.questionId);
        let questions = [];

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            questions = await db.collection('questions').find({ _id: { $in: questionIds.map(id => new mongoose.Types.ObjectId(id)) } }).toArray();
        } else {
            questions = fallbackData.questions.filter(q => questionIds.includes(q.id));
        }

        const starQuestions = questions.filter(q => q.type === 'star');
        for (const answer of answers) {
            if (starQuestions.some(q => (q._id || q.id).toString() === answer.questionId)) {
                const val = parseFloat(answer.answer);
                if (!isNaN(val) && val >= 1 && val <= 5) {
                    overallRating = val;
                    break;
                }
            }
        }

        if (overallRating === null && serverRating != null) {
            overallRating = parseFloat(serverRating);
        }

        let feedbackId = null;

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const result = await db.collection('feedback').insertOne({
                server_id: serverId ? new mongoose.Types.ObjectId(serverId) : null,
                overall_rating: overallRating,
                server_rating: server ? (serverRating || null) : null,
                comment: comment || null,
                device_info: deviceInfo,
                customer_name: customerName || null,
                customer_email: customerEmail || null,
                customer_phone: customerPhone || null,
                table_number: tableNumber ? String(tableNumber).slice(0, 32) : null,
                created_at: new Date()
            });
            feedbackId = result.insertedId;

            // Create answers
            for (const answer of answers) {
                if (answer.answer !== null && answer.answer !== undefined && answer.answer !== '') {
                    await db.collection('feedbackanswers').insertOne({
                        feedback_id: feedbackId,
                        question_id: new mongoose.Types.ObjectId(answer.questionId),
                        answer: String(answer.answer),
                        created_at: new Date()
                    });
                }
            }
        } else {
            feedbackId = generateId();
            fallbackData.feedback.push({
                id: feedbackId,
                server_id: serverId || null,
                overall_rating: overallRating,
                server_rating: serverRating || null,
                comment: comment || null,
                device_info: deviceInfo,
                customer_name: customerName || null,
                customer_email: customerEmail || null,
                customer_phone: customerPhone || null,
                table_number: tableNumber ? String(tableNumber).slice(0, 32) : null,
                created_at: new Date()
            });

            for (const answer of answers) {
                if (answer.answer !== null && answer.answer !== undefined && answer.answer !== '') {
                    fallbackData.feedbackAnswers.push({
                        id: generateId(),
                        feedback_id: feedbackId,
                        question_id: answer.questionId,
                        answer: String(answer.answer),
                        created_at: new Date()
                    });
                }
            }
            saveFallbackDataToFile();
        }

        res.status(201).json({
            success: true,
            feedbackId: feedbackId,
            message: 'Feedback submitted successfully',
        });

    } catch (err) {
        console.error('Feedback submission error:', err);
        res.status(500).json({ error: 'Failed to submit feedback' });
    }
});

// Get feedback (authenticated)
app.get('/api/feedback', authenticateToken, async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const requestedLimit = parseInt(req.query.limit) || 1000;
    const limit = Math.min(Math.max(requestedLimit, 1), 1000);
    const skip = (page - 1) * limit;
    const search = req.query.search || '';
    const serverId = req.query.serverId;
    const rating = req.query.rating ? parseInt(req.query.rating) : null;

    try {
        let items = [];
        let total = 0;

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            let filter = {};
            if (serverId) filter.server_id = new mongoose.Types.ObjectId(serverId);
            if (rating) filter.overall_rating = rating;

            if (search) {
                filter.comment = { $regex: search, $options: 'i' };
            }

            const feedbacks = await db.collection('feedback')
                .find(filter)
                .sort({ created_at: -1 })
                .skip(skip)
                .limit(limit)
                .toArray();

            total = await db.collection('feedback').countDocuments(filter);

            const serverIds = feedbacks.map(f => f.server_id);
            const servers = await db.collection('servers')
                .find({ _id: { $in: serverIds } })
                .toArray();
            const serverMap = {};
            servers.forEach(s => { serverMap[s._id.toString()] = s.name; });

            const feedbackIds = feedbacks.map(f => f._id);
            const feedbackAnswers = await db.collection('feedbackanswers')
                .find({ feedback_id: { $in: feedbackIds } })
                .toArray();

            const questionIds = [...new Set(feedbackAnswers.map(fa => fa.question_id))];
            const questions = await db.collection('questions')
                .find({ _id: { $in: questionIds } })
                .toArray();
            const questionMap = {};
            questions.forEach(q => { questionMap[q._id.toString()] = q; });

            const yesNoQuestions = Object.values(questionMap).filter(q => q.type === 'yes_no').sort((a, b) => (b.display_order || 0) - (a.display_order || 0));
            const q6Question = yesNoQuestions.length > 0 ? yesNoQuestions[0] : Object.values(questionMap).find(q => q.id === 'q6');
            const q6ObjectId = q6Question ? q6Question._id.toString() : null;

            const answersByFeedback = {};
            feedbackAnswers.forEach(fa => {
                const fid = fa.feedback_id.toString();
                if (!answersByFeedback[fid]) answersByFeedback[fid] = [];
                const q = questionMap[fa.question_id.toString()];
                if (q && q.type === 'text') {
                    answersByFeedback[fid].push({
                        questionId: fa.question_id,
                        questionText: q.text,
                        answer: fa.answer
                    });
                }
            });

            items = feedbacks.map(f => ({
                id: f._id,
                serverId: f.server_id,
                serverName: serverMap[f.server_id.toString()] || 'Unknown',
                overallRating: Number(f.overall_rating),
                serverRating: Number(f.server_rating),
                comment: f.comment,
                customerName: f.customer_name,
                customerEmail: f.customer_email,
                customerPhone: f.customer_phone,
                tableNumber: f.table_number || null,
                recommendation: q6ObjectId ? (feedbackAnswers.find(fa => fa.feedback_id.toString() === f._id.toString() && fa.question_id.toString() === q6ObjectId)?.answer || null) : null,
                createdAt: f.created_at,
                textAnswers: answersByFeedback[f._id.toString()] || []
            }));
        } else {
            let feedbacks = [...fallbackData.feedback];
            
            if (serverId) feedbacks = feedbacks.filter(f => f.server_id === serverId);
            if (rating) feedbacks = feedbacks.filter(f => f.overall_rating === rating);
            if (search) {
                feedbacks = feedbacks.filter(f => 
                    f.comment && f.comment.toLowerCase().includes(search.toLowerCase())
                );
            }

            total = feedbacks.length;
            feedbacks = feedbacks.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            const paginated = feedbacks.slice(skip, skip + limit);

            const serverMap = {};
            fallbackData.servers.forEach(s => { serverMap[s.id] = s.name; });

            const questionMap = {};
            fallbackData.questions.forEach(q => { questionMap[q.id] = q; });

            items = paginated.map(f => {
                const feedbackAnswers = fallbackData.feedbackAnswers.filter(fa => fa.feedback_id === f.id);
                const textAnswers = feedbackAnswers
                    .map(fa => {
                        const q = questionMap[fa.question_id];
                        return q && q.type === 'text' ? {
                            questionId: fa.question_id,
                            questionText: q.text,
                            answer: fa.answer
                        } : null;
                    })
                    .filter(Boolean);
                const yesNoQuestions = fallbackData.questions.filter(q => q.type === 'yes_no').sort((a, b) => (b.display_order || 0) - (a.display_order || 0));
                const lastYesNoId = yesNoQuestions.length > 0 ? yesNoQuestions[0].id : 'q6';
                const recommendationAnswer = feedbackAnswers.find(fa => fa.question_id === lastYesNoId)?.answer || null;
                return {
                    id: f.id,
                    serverId: f.server_id,
                    serverName: serverMap[f.server_id] || 'Unknown',
                    overallRating: f.overall_rating,
                    serverRating: f.server_rating,
                    comment: f.comment,
                    customerName: f.customer_name,
                    customerEmail: f.customer_email,
                    customerPhone: f.customer_phone,
                    tableNumber: f.table_number || null,
                    recommendation: recommendationAnswer,
                    createdAt: f.created_at,
                    textAnswers: textAnswers
                };
            });
        }

        res.json({
            items,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit)
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load feedback' });
    }
});

// Delete one feedback record and its answer rows (administrator-authenticated).
app.delete('/api/feedback/:id', authenticateToken, async (req, res) => {
    const id = String(req.params.id || '');
    try {
        if (isMongoConnected) {
            if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid feedback ID' });
            const db = mongoose.connection.db;
            const feedbackId = new mongoose.Types.ObjectId(id);
            const deleted = await db.collection('feedback').deleteOne({ _id: feedbackId });
            if (!deleted.deletedCount) return res.status(404).json({ error: 'Feedback not found' });
            await db.collection('feedbackanswers').deleteMany({ feedback_id: feedbackId });
        } else {
            const index = fallbackData.feedback.findIndex(item => String(item.id) === id);
            if (index < 0) return res.status(404).json({ error: 'Feedback not found' });
            fallbackData.feedback.splice(index, 1);
            fallbackData.feedbackAnswers = fallbackData.feedbackAnswers.filter(item => String(item.feedback_id) !== id);
            saveFallbackDataToFile();
        }
        res.json({ success: true });
    } catch (err) {
        console.error('Feedback deletion error:', err);
        res.status(500).json({ error: 'Failed to delete feedback' });
    }
});

// Get single feedback
app.get('/api/feedback/:id', authenticateToken, async (req, res) => {
    const id = req.params.id;

    try {
        let feedback = null;
        let answers = [];

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            feedback = await db.collection('feedback').findOne({ _id: new mongoose.Types.ObjectId(id) });
            if (!feedback) {
                return res.status(404).json({ error: 'Feedback not found' });
            }

            const server = await db.collection('servers').findOne({ _id: feedback.server_id });
            const feedbackAnswers = await db.collection('feedbackanswers')
                .find({ feedback_id: new mongoose.Types.ObjectId(id) })
                .toArray();
            
            const questionIds = feedbackAnswers.map(fa => fa.question_id);
            const questions = await db.collection('questions')
                .find({ _id: { $in: questionIds } })
                .toArray();
            const questionMap = {};
            questions.forEach(q => { questionMap[q._id.toString()] = q; });

            answers = feedbackAnswers.map(fa => ({
                questionId: fa.question_id,
                questionText: questionMap[fa.question_id.toString()]?.text || 'Unknown',
                category: questionMap[fa.question_id.toString()]?.category || 'General',
                answer: fa.answer
            }));

            res.json({
                id: feedback._id,
                serverId: feedback.server_id,
                serverName: server?.name || 'Unknown',
                overallRating: feedback.overall_rating,
                serverRating: feedback.server_rating,
                comment: feedback.comment,
                customerName: feedback.customer_name,
                customerEmail: feedback.customer_email,
                customerPhone: feedback.customer_phone,
                createdAt: feedback.created_at,
                answers
            });
        } else {
            feedback = fallbackData.feedback.find(f => f.id === id);
            if (!feedback) {
                return res.status(404).json({ error: 'Feedback not found' });
            }

            const server = fallbackData.servers.find(s => s.id === feedback.server_id);
            const feedbackAnswers = fallbackData.feedbackAnswers.filter(fa => fa.feedback_id === id);
            const questionMap = {};
            fallbackData.questions.forEach(q => { questionMap[q.id] = q; });

            answers = feedbackAnswers.map(fa => ({
                questionId: fa.question_id,
                questionText: questionMap[fa.question_id]?.text || 'Unknown',
                category: questionMap[fa.question_id]?.category || 'General',
                answer: fa.answer
            }));

            res.json({
                id: feedback.id,
                serverId: feedback.server_id,
                serverName: server?.name || 'Unknown',
                overallRating: feedback.overall_rating,
                serverRating: feedback.server_rating,
                comment: feedback.comment,
                customerName: feedback.customer_name,
                customerEmail: feedback.customer_email,
                customerPhone: feedback.customer_phone,
                createdAt: feedback.created_at,
                answers
            });
        }

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load feedback' });
    }
});

// =============================================
// CUSTOMER ROUTES
// =============================================

// Submit customer contact info (public)
app.post('/api/customers', [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('email').optional({ checkFalsy: true }).isEmail().withMessage('Enter a valid email or leave it blank'),
    body('phone').trim().notEmpty().withMessage('Phone number is required'),
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ error: errors.array()[0].msg });
    }

    const { name, phone, marketingConsent = false } = req.body;
    const normalizedEmail = String(req.body.email || '').trim().toLowerCase();

    try {
        const customer = {
            id: 'cust_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9),
            name: name.trim(),
            email: normalizedEmail,
            phone: phone.trim(),
            marketing_consent: marketingConsent === true,
            marketing_consent_at: marketingConsent === true ? new Date() : null,
            unsubscribed_at: null,
            created_at: new Date()
        };

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const existing = customer.email ? await db.collection('customers').findOne({ email: customer.email }) : null;
            if (existing) {
                const updates = { name: customer.name, phone: customer.phone, updated_at: new Date() };
                if (marketingConsent === true) {
                    updates.marketing_consent = true;
                    updates.marketing_consent_at = existing.marketing_consent_at || new Date();
                    updates.unsubscribed_at = null;
                }
                await db.collection('customers').updateOne({ _id: existing._id }, { $set: updates });
                customer.id = existing._id;
                customer.created_at = existing.created_at || customer.created_at;
                customer.marketing_consent = marketingConsent === true || existing.marketing_consent === true;
                customer.marketing_consent_at = existing.marketing_consent_at || customer.marketing_consent_at;
                customer.unsubscribed_at = marketingConsent === true ? null : existing.unsubscribed_at || null;
            } else {
                const result = await db.collection('customers').insertOne(customer);
                customer.id = result.insertedId;
            }
        } else {
            const existing = customer.email ? fallbackData.customers.find(c => String(c.email || '').toLowerCase() === customer.email) : null;
            if (existing) {
                existing.name = customer.name;
                existing.phone = customer.phone;
                if (marketingConsent === true) {
                    existing.marketing_consent = true;
                    existing.marketing_consent_at = existing.marketing_consent_at || new Date();
                    existing.unsubscribed_at = null;
                }
                customer.id = existing.id;
                customer.marketing_consent = existing.marketing_consent === true;
                customer.created_at = existing.created_at;
            } else fallbackData.customers.push(customer);
            saveFallbackDataToFile();
        }

        res.status(201).json({ success: true, customer });
    } catch (err) {
        console.error('Customer submission error:', err);
        res.status(500).json({ error: 'Failed to save customer info' });
    }
});

// Customer subscription is explicit and can be withdrawn through the email unsubscribe link.
app.post('/api/customers/subscribe', [
    body('email').isEmail().withMessage('A valid email is required')
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });
    const email = String(req.body.email).trim().toLowerCase();
    try {
        if (isMongoConnected) {
            const result = await mongoose.connection.db.collection('customers').updateOne(
                { email }, { $set: { marketing_consent: true, marketing_consent_at: new Date(), unsubscribed_at: null, updated_at: new Date() } }
            );
            if (!result.matchedCount) return res.status(404).json({ error: 'Customer record not found. Please submit your contact details first.' });
        } else if (process.env.NODE_ENV !== 'production' && fallbackData) {
            const customer = fallbackData.customers.find(c => String(c.email || '').toLowerCase() === email);
            if (!customer) return res.status(404).json({ error: 'Customer record not found.' });
            customer.marketing_consent = true; customer.marketing_consent_at = new Date(); customer.unsubscribed_at = null; saveFallbackDataToFile();
        } else return res.status(503).json({ error: 'Database unavailable. Please try again later.' });
        res.json({ success: true, message: 'You are subscribed to Avera updates.' });
    } catch (err) {
        console.error('Customer subscription error:', err);
        res.status(500).json({ error: 'Could not save your subscription.' });
    }
});

// Promotional email campaigns are restricted to customers who explicitly opted in.
app.get('/api/campaigns', authenticateToken, async (req,res)=>{
 try{const rows=isMongoConnected?await mongoose.connection.db.collection('email_campaigns').find({}, {projection:{subject:1,sent:1,failed:1,status:1,created_at:1}}).sort({created_at:-1}).limit(30).toArray():[];res.json(rows.map(c=>({id:c._id,subject:c.subject,sent:c.sent||0,failed:c.failed||0,status:c.status||'sent',createdAt:c.created_at})));}catch(e){console.error(e);res.status(500).json({error:'Failed to load campaigns'});}
});
app.post('/api/campaigns/send', authenticateToken, [body('subject').trim().isLength({min:3,max:140}),body('message').trim().isLength({min:10,max:5000})], async(req,res)=>{
 const errors=validationResult(req);if(!errors.isEmpty())return res.status(400).json({error:errors.array()[0].msg});
 const mailjetPublicKey=process.env.MAILJET_API_KEY||process.env.MJ_APIKEY_PUBLIC;const mailjetPrivateKey=process.env.MAILJET_API_SECRET||process.env.MJ_APIKEY_PRIVATE;const mailjetFromEmail=process.env.MAILJET_FROM_EMAIL||process.env.SENDER_EMAIL;const mailjetFromName=process.env.MAILJET_FROM_NAME||process.env.SENDER_NAME||'Avera';
 if(!mailjetPublicKey||!mailjetPrivateKey||!mailjetFromEmail)return res.status(503).json({error:'Configure MJ_APIKEY_PUBLIC, MJ_APIKEY_PRIVATE and SENDER_EMAIL (or the MAILJET_API_KEY, MAILJET_API_SECRET and MAILJET_FROM_EMAIL equivalents) in Render.'});
 if(!isMongoConnected)return res.status(503).json({error:'MongoDB must be connected before sending. No emails were sent.'});
 const db=mongoose.connection.db,subject=String(req.body.subject).trim(),message=String(req.body.message).trim();
 try{
  const list=await db.collection('customers').find({email:{$type:'string',$ne:''}}).sort({created_at:-1}).toArray();
  const latestByEmail=new Map();
  for(const c of list){const key=String(c.email).toLowerCase();if(!latestByEmail.has(key))latestByEmail.set(key,c);}
  const eligible=[...latestByEmail.values()].filter(c=>c.marketing_consent===true&&!c.unsubscribed_at);
  const requestedCustomerId=req.body.customerId?String(req.body.customerId):'';
  const manualEmail=String(req.body.recipientEmail||'').trim().toLowerCase();
  const validEmail=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(manualEmail);
  if(manualEmail&&!validEmail)return res.status(400).json({error:'Enter a valid recipient email address.'});
  if(manualEmail&&requestedCustomerId)return res.status(400).json({error:'Choose either a saved customer or a direct email address.'});
  const recipients=manualEmail?[{email:manualEmail,name:'there',direct_message:true}]:requestedCustomerId?eligible.filter(c=>String(c._id)===requestedCustomerId).slice(0,1):eligible.slice(0,200);
  if(requestedCustomerId&&!recipients.length)return res.status(403).json({error:'This customer has not subscribed to Avera email updates.'});
  if(!recipients.length)return res.status(400).json({error:'No customers have opted in to promotional emails yet. You can send a one-to-one direct email by entering an address.'});
  const campaign=await db.collection('email_campaigns').insertOne({subject,sent:0,failed:0,status:'sending',provider:'mailjet',recipient_customer_id:requestedCustomerId||null,recipient_email:manualEmail||null,direct_message:!!manualEmail,created_at:new Date(),created_by:req.user.email});
  const site=(process.env.FRONTEND_URL||'https://table-voice.pages.dev').replace(/\/$/,'');
  const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let sent=0,failed=0;
  for(const customer of recipients){
   const token=customer.direct_message?null:jwt.sign({email:String(customer.email).toLowerCase(),purpose:'marketing-unsubscribe'},JWT_SECRET,{expiresIn:'10y'});
   const apiBase=(process.env.API_BASE_URL||'https://customer-feedback-rev1.onrender.com/api').replace(/\/$/,'');
   const unsub=token?apiBase+'/marketing/unsubscribe?token='+encodeURIComponent(token):'';
   const safeName=esc(customer.name||'there');
   const bodyHtml=esc(message).replace(/\r?\n/g,'<br>');
   const html='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>'+esc(subject)+'</title></head><body style="margin:0;padding:0;background:#f2f4ef;font-family:Arial,Helvetica,sans-serif;color:#26382e"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">A personal note from Avera. '+esc(subject)+'</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f2f4ef;padding:36px 12px"><tr><td align="center"><table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e5e9e2;border-radius:14px;overflow:hidden"><tr><td align="center" style="padding:30px 22px 27px;background:#173f31"><div style="font-family:Georgia,serif;font-size:34px;line-height:1.1;font-weight:bold;letter-spacing:1px;color:#fffdf8">Avera<span style="color:#d8bd83">✦</span></div><div style="font-size:10px;line-height:1.6;letter-spacing:2.2px;font-weight:bold;color:#e1c995;margin-top:12px">A PLACE TO GATHER · A MOMENT TO REMEMBER</div></td></tr><tr><td style="padding:38px 38px 34px"><div style="font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#a17b3e;font-weight:bold;margin:0 0 16px">A personal message from Avera</div><h1 style="font-family:Georgia,serif;font-size:27px;line-height:1.3;font-weight:normal;color:#173f31;margin:0 0 24px;overflow-wrap:anywhere">'+esc(subject)+'</h1><p style="font-size:16px;line-height:1.7;color:#34463b;margin:0 0 18px">Hello '+safeName+',</p><div style="font-size:15px;line-height:1.9;color:#4a554d;overflow-wrap:anywhere">'+bodyHtml+'</div><p style="font-size:15px;line-height:1.7;color:#34463b;margin:28px 0 3px">Warm regards,</p><p style="font-size:15px;line-height:1.6;color:#173f31;font-weight:bold;margin:0 0 25px">The Avera Team</p><table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0"><tr><td bgcolor="#1d5945" style="border-radius:6px"><a href="'+site+'" style="display:inline-block;padding:14px 25px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:bold">Discover Avera&nbsp; →</a></td></tr></table></td></tr><tr><td style="padding:23px 28px;background:#f7f6f1;border-top:1px solid #e9e9df;text-align:center"><p style="font-size:12px;line-height:1.7;color:#68756b;margin:0 0 8px">Thank you for being part of the Avera experience.</p><p style="font-size:11px;line-height:1.8;color:#899087;margin:0">'+(customer.direct_message?'This is a direct email sent by the Avera team.':'You are receiving this email because you subscribed to Avera updates.<br><a href="'+unsub+'" style="color:#1d5945;text-decoration:underline">Unsubscribe from email updates</a>')+'</p></td></tr></table><p style="font-size:11px;line-height:1.6;color:#9aa198;text-align:center;margin:18px 0 0">© Avera · Guest Experience</p></td></tr></table></body></html>';
   try{const auth=Buffer.from(mailjetPublicKey+':'+mailjetPrivateKey).toString('base64');const r=await fetch('https://api.mailjet.com/v3.1/send',{method:'POST',headers:{Authorization:'Basic '+auth,'Content-Type':'application/json'},body:JSON.stringify({Messages:[{From:{Email:mailjetFromEmail,Name:mailjetFromName},To:[{Email:customer.email}],Subject:subject,HTMLPart:html,TextPart:'Hello '+String(customer.name||'there')+',\n\n'+message+'\n\nWarm regards,\nThe Avera Team'+(unsub?'\n\nUnsubscribe: '+unsub:''),...(token?{Headers:{'List-Unsubscribe':'<'+unsub+'>','List-Unsubscribe-Post':'List-Unsubscribe=One-Click'}}:{}),CustomID:'avera-campaign-'+String(campaign.insertedId)}]})});const data=await r.json().catch(()=>({}));if(r.ok&&data.Messages?.[0]?.Status==='success')sent++;else{console.error('Mailjet delivery failed:',r.status,data.Messages?.[0]?.Errors?.[0]?.ErrorMessage||'Provider rejected message');failed++;}}catch(e){console.error('Mailjet request failed:',e.message);failed++;}
  }
  await db.collection('email_campaigns').updateOne({_id:campaign.insertedId},{$set:{sent,failed,status:failed?(sent?'partial':'failed'):'sent',completed_at:new Date()}});
  res.json({success:true,sent,failed,total:recipients.length});
 }catch(e){console.error('Campaign send error:',e);res.status(500).json({error:'Failed to send campaign'});}
});
app.get('/api/marketing/unsubscribe',async(req,res)=>{
 try{const d=jwt.verify(String(req.query.token||''),JWT_SECRET);if(d.purpose!=='marketing-unsubscribe'||!d.email)throw Error('Bad token');const email=String(d.email).toLowerCase();if(isMongoConnected)await mongoose.connection.db.collection('customers').updateMany({email},{$set:{marketing_consent:false,unsubscribed_at:new Date()}});else if(process.env.NODE_ENV!=='production'&&fallbackData){fallbackData.customers.forEach(c=>{if(String(c.email||'').toLowerCase()===email){c.marketing_consent=false;c.unsubscribed_at=new Date();}});saveFallbackDataToFile();}else{return res.status(503).type('html').send('<main style="font-family:Arial;text-align:center;margin:15vh auto"><h1>Service temporarily unavailable</h1><p>Please try again shortly.</p></main>');}res.type('html').send('<main style="font-family:Arial;text-align:center;margin:15vh auto"><h1>You are unsubscribed</h1><p>Avera will no longer send promotional emails.</p></main>');}catch(e){res.status(400).type('html').send('<main style="font-family:Arial;text-align:center;margin:15vh auto"><h1>Invalid or expired unsubscribe link</h1></main>');}
});

// Get all customers (authenticated)
app.get('/api/customers', authenticateToken, async (req, res) => {
    try {
        let customers = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            customers = await db.collection('customers').find().sort({ created_at: -1 }).toArray();
            customers = customers.map(c => ({
                id: c._id,
                name: c.name,
                email: c.email,
                phone: c.phone,
                marketingConsent: c.marketing_consent === true,
                createdAt: c.created_at
            }));
        } else {
            customers = [...fallbackData.customers].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        }
        res.json(customers);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load customers' });
    }
});

// Delete one customer contact record (administrator-authenticated).
app.delete('/api/customers/:id', authenticateToken, async (req, res) => {
    const id = String(req.params.id || '');
    try {
        if (isMongoConnected) {
            if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid customer ID' });
            const result = await mongoose.connection.db.collection('customers').deleteOne({ _id: new mongoose.Types.ObjectId(id) });
            if (!result.deletedCount) return res.status(404).json({ error: 'Customer not found' });
        } else {
            const index = fallbackData.customers.findIndex(customer => String(customer.id || customer._id) === id);
            if (index < 0) return res.status(404).json({ error: 'Customer not found' });
            fallbackData.customers.splice(index, 1);
            saveFallbackDataToFile();
        }
        res.json({ success: true });
    } catch (err) {
        console.error('Customer deletion error:', err);
        res.status(500).json({ error: 'Failed to delete customer information' });
    }
});

// Download customers as PDF (authenticated) - 20 customers per page
app.get('/api/customers/download-pdf', authenticateToken, async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        let customers = [];
        let total = 0;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            total = await db.collection('customers').countDocuments();
            customers = await db.collection('customers').find().sort({ created_at: -1 }).skip(skip).limit(limit).toArray();
        } else {
            const sorted = [...fallbackData.customers].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            total = sorted.length;
            customers = sorted.slice(skip, skip + limit);
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=customers.pdf');

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        const chunks = [];
        doc.on('data', chunk => chunks.push(chunk));
        doc.on('end', () => res.send(Buffer.concat(chunks)));
        doc.on('error', (err) => {
            console.error('PDF generation error:', err);
            if (!res.headersSent) res.status(500).json({ error: 'Failed to generate PDF' });
        });

        doc.fontSize(20).text('Avera - Customer List', { align: 'center' });
        doc.moveDown(0.5);
        doc.fontSize(10).text(`Page ${page} | Generated on: ${new Date().toLocaleString()} | Showing ${skip + 1}-${Math.min(skip + limit, total)} of ${total}`, { align: 'center' });
        doc.moveDown(1);

        doc.fontSize(14).text('Customers', { underline: true });
        doc.moveDown(0.3);

        const startX = 50;
        const colWidths = [150, 200, 120, 80];
        const rowHeight = 18;
        let currentY = doc.y;

        doc.fontSize(10).font('Helvetica-Bold');
        doc.text('Name', startX, currentY, { width: colWidths[0] });
        doc.text('Email', startX + colWidths[0], currentY, { width: colWidths[1] });
        doc.text('Phone', startX + colWidths[0] + colWidths[1], currentY, { width: colWidths[2] });
        doc.text('Date Added', startX + colWidths[0] + colWidths[1] + colWidths[2], currentY, { width: colWidths[3] });
        doc.font('Helvetica');
        currentY += 20;

        customers.forEach((c, idx) => {
            if (idx > 0 && idx % 20 === 0) {
                doc.addPage();
                currentY = 50;
                doc.fontSize(10).font('Helvetica-Bold');
                doc.text('Name', startX, currentY, { width: colWidths[0] });
                doc.text('Email', startX + colWidths[0], currentY, { width: colWidths[1] });
                doc.text('Phone', startX + colWidths[0] + colWidths[1], currentY, { width: colWidths[2] });
                doc.text('Date Added', startX + colWidths[0] + colWidths[1] + colWidths[2], currentY, { width: colWidths[3] });
                doc.font('Helvetica');
                currentY += 20;
            }

            const name = c.name || '';
            const email = c.email || '';
            const phone = c.phone || '';
            const date = new Date(c.created_at).toLocaleDateString();

            doc.text(name, startX, currentY, { width: colWidths[0] });
            doc.text(email, startX + colWidths[0], currentY, { width: colWidths[1] });
            doc.text(phone, startX + colWidths[0] + colWidths[1], currentY, { width: colWidths[2] });
            doc.text(date, startX + colWidths[0] + colWidths[1] + colWidths[2], currentY, { width: colWidths[3] });

            currentY += rowHeight;
        });

        doc.end();
    } catch (err) {
        console.error(err);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to download customers PDF' });
    }
});

// Helper to convert JSON data to CSV
function jsonToCsv(data, fields) {
    const header = fields.map(f => f.label).join(',');
    const rows = data.map(item => {
        return fields.map(f => {
            let value = item[f.key];
            if (value === null || value === undefined) value = '';
            if (typeof value === 'object') value = JSON.stringify(value);
            const str = String(value);
            if (str.includes(',') || str.includes('"') || str.includes('\n')) {
                return '"' + str.replace(/"/g, '""') + '"';
            }
            return str;
        }).join(',');
    });
    return [header, ...rows].join('\n');
}

// Download customers as CSV (Excel-compatible)
app.get('/api/customers/download-excel', authenticateToken, async (req, res) => {
    try {
        let customers = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            customers = await db.collection('customers').find().sort({ created_at: -1 }).toArray();
        } else {
            const sorted = [...fallbackData.customers].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            customers = sorted;
        }

        const csv = jsonToCsv(customers, [
            { key: 'name', label: 'Name' },
            { key: 'email', label: 'Email' },
            { key: 'phone', label: 'Phone' },
            { key: 'created_at', label: 'Date Added' }
        ]);

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename=customers.csv');
        res.send(csv);h
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to download customers Excel' });
    }
});

// Download feedback as CSV (Excel-compatible)
app.get('/api/feedback/download-excel', authenticateToken, async (req, res) => {
    try {
        let items = [];
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const feedbacks = await db.collection('feedback').find().sort({ created_at: -1 }).toArray();

            const serverIds = [...new Set(feedbacks.map(f => f.server_id))];
            const servers = await db.collection('servers').find({ _id: { $in: serverIds } }).toArray();
            const serverMap = {};
            servers.forEach(s => { serverMap[s._id.toString()] = s.name; });

            const feedbackIds = feedbacks.map(f => f._id);
            const feedbackAnswers = await db.collection('feedbackanswers').find({ feedback_id: { $in: feedbackIds } }).toArray();

            const questionIds = [...new Set(feedbackAnswers.map(fa => fa.question_id))];
            const questions = await db.collection('questions').find({ _id: { $in: questionIds } }).toArray();
            const questionMap = {};
            questions.forEach(q => { questionMap[q._id.toString()] = q; });

            const yesNoQuestions = Object.values(questionMap).filter(q => q.type === 'yes_no').sort((a, b) => (b.display_order || 0) - (a.display_order || 0));
            const q6Question = yesNoQuestions.length > 0 ? yesNoQuestions[0] : Object.values(questionMap).find(q => q.id === 'q6');
            const q6ObjectId = q6Question ? q6Question._id.toString() : null;

            items = feedbacks.map(f => {
                const textAnswers = feedbackAnswers.filter(fa => fa.feedback_id.toString() === f._id.toString() && q6ObjectId && fa.question_id.toString() === q6ObjectId);
                const recommendation = textAnswers.length > 0 ? textAnswers[0].answer : '';
                const allTextAnswers = feedbackAnswers.filter(fa => fa.feedback_id.toString() === f._id.toString());
                const textAnswerStrings = allTextAnswers.map(fa => {
                    const q = questionMap[fa.question_id.toString()];
                    return q && q.type === 'text' ? `${q.text}: ${fa.answer}` : null;
                }).filter(Boolean).join('; ');

                return {
                    customerName: f.customer_name || '',
                    customerEmail: f.customer_email || '',
                    customerPhone: f.customer_phone || '',
                    server: serverMap[f.server_id.toString()] || 'Unknown',
                    overallRating: Number(f.overall_rating) || 0,
                    serverRating: Number(f.server_rating) || 0,
                    writtenFeedback: textAnswerStrings || '',
                    willReturn: recommendation,
                    date: new Date(f.created_at).toLocaleDateString()
                };
            });
        } else {
            const fb = [...fallbackData.feedback].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            items = fb.map(f => {
                const recommendation = fallbackData.feedbackAnswers.find(fa => fa.feedback_id === f.id && fa.question_id === 'q6')?.answer || '';
                return {
                    customerName: f.customer_name || '',
                    customerEmail: f.customer_email || '',
                    customerPhone: f.customer_phone || '',
                    server: fallbackData.servers.find(s => s.id === f.server_id)?.name || 'Unknown',
                    overallRating: Number(f.overall_rating) || 0,
                    serverRating: Number(f.server_rating) || 0,
                    writtenFeedback: f.comment || '',
                    willReturn: recommendation,
                    date: new Date(f.created_at).toLocaleDateString()
                };
            });
        }

        const csv = jsonToCsv(items, [
            { key: 'customerName', label: 'Customer' },
            { key: 'customerEmail', label: 'Email' },
            { key: 'customerPhone', label: 'Phone' },
            { key: 'server', label: 'Server' },
            { key: 'overallRating', label: 'Overall' },
            { key: 'serverRating', label: 'Server Rating' },
            { key: 'writtenFeedback', label: 'Written Feedback' },
            { key: 'willReturn', label: 'Will Return' },
            { key: 'date', label: 'Date' }
        ]);

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename=feedback.csv');
        res.send(csv);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to download feedback Excel' });
    }
});

// =============================================
// ANALYTICS ROUTES
// =============================================

app.get('/api/analytics/dashboard', authenticateToken, async (req, res) => {
    try {
        let data = {};

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const [
                totalFeedback,
                totalRatings,
                serverRatings,
                todayFeedback,
                avgRestaurant,
                avgServer,
                positive,
                negative,
                total
            ] = await Promise.all([
                db.collection('feedback').countDocuments(),
                db.collection('feedback').countDocuments({ overall_rating: { $ne: null } }),
                db.collection('feedback').countDocuments({ server_rating: { $ne: null } }),
                db.collection('feedback').countDocuments({
                    created_at: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) }
                }),
                db.collection('feedback').aggregate([
                    { $match: { overall_rating: { $ne: null } } },
                    { $group: { _id: null, avg: { $avg: '$overall_rating' } } }
                ]).toArray(),
                db.collection('feedback').aggregate([
                    { $match: { server_rating: { $ne: null } } },
                    { $group: { _id: null, avg: { $avg: '$server_rating' } } }
                ]).toArray(),
                db.collection('feedback').countDocuments({ overall_rating: { $gte: 4 } }),
                db.collection('feedback').countDocuments({ overall_rating: { $lte: 2 } }),
                db.collection('feedback').countDocuments({ overall_rating: { $ne: null } })
            ]);

            const avgRestaurantRating = avgRestaurant.length > 0 ? avgRestaurant[0].avg : 0;
            const avgServerRating = avgServer.length > 0 ? avgServer[0].avg : 0;
            const totalWithRating = total || 1;

            // Get trend data
            const trend = [];
            for (let i = 6; i >= 0; i--) {
                const date = new Date();
                date.setDate(date.getDate() - i);
                const startOfDay = new Date(date.setHours(0, 0, 0, 0));
                const endOfDay = new Date(date.setHours(23, 59, 59, 999));
                
                const result = await db.collection('feedback').aggregate([
                    {
                        $match: {
                            created_at: { $gte: startOfDay, $lte: endOfDay },
                            overall_rating: { $ne: null }
                        }
                    },
                    {
                        $group: {
                            _id: null,
                            avg: { $avg: '$overall_rating' },
                            count: { $sum: 1 }
                        }
                    }
                ]).toArray();
                
                trend.push({
                    label: startOfDay.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                    value: result.length > 0 ? result[0].avg : 0,
                    count: result.length > 0 ? result[0].count : 0
                });
            }

            // Get distribution
            const distribution = [];
            for (let r = 5; r >= 1; r--) {
                const count = await db.collection('feedback').countDocuments({ overall_rating: r });
                distribution.push({
                    label: `${r}★`,
                    count: count
                });
            }

            // Get recent feedback
            const recentFeedback = await db.collection('feedback')
                .find()
                .sort({ created_at: -1 })
                .limit(10)
                .toArray();

            const serverIds = recentFeedback.map(f => f.server_id);
            const servers = await db.collection('servers')
                .find({ _id: { $in: serverIds } })
                .toArray();
            const serverMap = {};
            servers.forEach(s => { serverMap[s._id.toString()] = s.name; });

            const recent = recentFeedback.map(f => ({
                id: f._id,
                serverName: serverMap[f.server_id.toString()] || 'Unknown',
                overallRating: f.overall_rating,
                serverRating: f.server_rating,
                comment: f.comment,
                createdAt: f.created_at
            }));

            data = {
                totalFeedback,
                avgRestaurantRating,
                avgServerRating,
                todayFeedback: todayFeedback,
                restaurantRatings: totalRatings,
                serverRatings: serverRatings,
                positivePercentage: Math.round((positive / totalWithRating) * 100),
                negativePercentage: Math.round((negative / totalWithRating) * 100),
                trend,
                distribution,
                recentFeedback: recent
            };
        } else {
            // Fallback data
            const fb = fallbackData.feedback;
            const total = fb.length;
            const totalWithRating = fb.filter(f => f.overall_rating !== null).length || 1;
            const avgRest = totalWithRating > 0 ? fb.reduce((a, b) => a + (b.overall_rating || 0), 0) / totalWithRating : 0;
            const avgServ = fb.filter(f => f.server_rating !== null).length > 0 ? 
                fb.reduce((a, b) => a + (b.server_rating || 0), 0) / fb.filter(f => f.server_rating !== null).length : 0;
            const today = fb.filter(f => new Date(f.created_at).toDateString() === new Date().toDateString()).length;
            const positive = fb.filter(f => f.overall_rating >= 4).length;
            const negative = fb.filter(f => f.overall_rating <= 2).length;

            // Trend data
            const trend = [];
            for (let i = 6; i >= 0; i--) {
                const date = new Date();
                date.setDate(date.getDate() - i);
                const startOfDay = new Date(date.setHours(0, 0, 0, 0));
                const dayFeedbacks = fb.filter(f => {
                    const fDate = new Date(f.created_at);
                    return fDate >= startOfDay && fDate < new Date(startOfDay.getTime() + 86400000);
                });
                const avg = dayFeedbacks.filter(f => f.overall_rating !== null).length > 0 ?
                    dayFeedbacks.reduce((a, b) => a + (b.overall_rating || 0), 0) / dayFeedbacks.filter(f => f.overall_rating !== null).length : 0;
                trend.push({
                    label: startOfDay.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                    value: avg,
                    count: dayFeedbacks.length
                });
            }

            // Distribution
            const distribution = [];
            for (let r = 5; r >= 1; r--) {
                distribution.push({
                    label: `${r}★`,
                    count: fb.filter(f => f.overall_rating === r).length
                });
            }

            // Recent feedback
            const recent = fb.slice(-10).reverse().map(f => ({
                id: f.id,
                serverName: fallbackData.servers.find(s => s.id === f.server_id)?.name || 'Unknown',
                overallRating: f.overall_rating,
                serverRating: f.server_rating,
                comment: f.comment,
                createdAt: f.created_at
            }));

            data = {
                totalFeedback: total,
                avgRestaurantRating: avgRest,
                avgServerRating: avgServ,
                todayFeedback: today,
                restaurantRatings: totalWithRating,
                serverRatings: fb.filter(f => f.server_rating !== null).length,
                positivePercentage: Math.round((positive / totalWithRating) * 100),
                negativePercentage: Math.round((negative / totalWithRating) * 100),
                trend,
                distribution,
                recentFeedback: recent
            };
        }

        res.json(data);

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load dashboard data' });
    }
});

// Reports analytics
app.get('/api/analytics/reports', authenticateToken, async (req, res) => {
    try {
        let data = {};

        if (isMongoConnected) {
            const db = mongoose.connection.db;
            
            const totalFeedback = await db.collection('feedback').countDocuments();
            const avgRestaurant = await db.collection('feedback').aggregate([
                { $match: { overall_rating: { $ne: null } } },
                { $group: { _id: null, avg: { $avg: '$overall_rating' } } }
            ]).toArray();
            const avgServer = await db.collection('feedback').aggregate([
                { $match: { server_rating: { $ne: null } } },
                { $group: { _id: null, avg: { $avg: '$server_rating' } } }
            ]).toArray();

            // Server rankings
            const serverRankings = await db.collection('feedback').aggregate([
                { $match: { server_rating: { $ne: null } } },
                {
                    $group: {
                        _id: '$server_id',
                        count: { $sum: 1 },
                        totalStars: { $sum: '$server_rating' },
                        avgRating: { $avg: '$server_rating' }
                    }
                },
                {
                    $lookup: {
                        from: 'servers',
                        localField: '_id',
                        foreignField: '_id',
                        as: 'server'
                    }
                },
                { $unwind: '$server' },
                { $match: { 'server.status': 'active' } },
                { $sort: { totalStars: -1, avgRating: -1, count: -1 } }
            ]).toArray();

            // Category ratings
            const categoryRatings = await db.collection('feedbackanswers').aggregate([
                {
                    $lookup: {
                        from: 'questions',
                        localField: 'question_id',
                        foreignField: '_id',
                        as: 'question'
                    }
                },
                { $unwind: '$question' },
                {
                    $match: {
                        'question.type': 'star'
                    }
                },
                {
                    $group: {
                        _id: '$question.category',
                        avgRating: { $avg: { $toDouble: '$answer' } },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { avgRating: -1 } }
            ]).toArray();

            const yesNoQuestions = await db.collection('questions').find({ type: 'yes_no' }).sort({ display_order: -1 }).limit(1).toArray();
            const q6Question = yesNoQuestions.length > 0 ? yesNoQuestions[0] : await db.collection('questions').findOne({ id: 'q6' });
            const q6Answers = q6Question ? await db.collection('feedbackanswers').find({ question_id: q6Question._id }).toArray() : [];
            const willReturn = q6Answers.filter(a => a.answer === 'Yes').length;
            const willNotReturn = q6Answers.filter(a => a.answer === 'No').length;

            data = {
                totalFeedback,
                avgRestaurantRating: avgRestaurant.length > 0 ? avgRestaurant[0].avg : 0,
                avgServerRating: avgServer.length > 0 ? avgServer[0].avg : 0,
                bestServer: serverRankings.length > 0 ? {
                    name: serverRankings[0].server.name,
                    avgRating: serverRankings[0].avgRating || 0,
                    count: serverRankings[0].count
                } : null,
                worstServer: serverRankings.length > 0 ? {
                    name: serverRankings[serverRankings.length - 1].server.name,
                    avgRating: serverRankings[serverRankings.length - 1].avgRating || 0,
                    count: serverRankings[serverRankings.length - 1].count
                } : null,
                serverRankings: serverRankings.map(s => ({
                    id: s._id,
                    name: s.server.name,
                    count: s.count,
                    totalStars: s.totalStars || 0,
                    avgRating: s.avgRating || 0
                })),
                categoryRatings: categoryRatings.map(c => ({
                    category: c._id || 'Uncategorized',
                    avgRating: c.avgRating || 0,
                    count: c.count
                })),
                willReturn,
                willNotReturn
            };
        } else {
            const fb = fallbackData.feedback;
            const total = fb.length;
            const avgRest = fb.filter(f => f.overall_rating !== null).length > 0 ?
                fb.reduce((a, b) => a + (b.overall_rating || 0), 0) / fb.filter(f => f.overall_rating !== null).length : 0;
            const avgServ = fb.filter(f => f.server_rating !== null).length > 0 ?
                fb.reduce((a, b) => a + (b.server_rating || 0), 0) / fb.filter(f => f.server_rating !== null).length : 0;

            // Server rankings
            const serverRankings = fallbackData.servers
                .filter(s => s.status === 'active')
                .map(s => {
                    const reviews = fb.filter(f => f.server_id === s.id && f.server_rating !== null);
                    const totalStars = reviews.reduce((a, b) => a + (b.server_rating || 0), 0);
                    const avg = reviews.length > 0 ? totalStars / reviews.length : 0;
                    return { 
                        id: s.id, 
                        name: s.name, 
                        count: reviews.length, 
                        totalStars: totalStars,
                        avgRating: avg 
                    };
                })
                .filter(s => s.count > 0)
                .sort((a, b) => {
                    const starsDiff = (b.totalStars || 0) - (a.totalStars || 0);
                    if (starsDiff !== 0) return starsDiff;
                    const avgDiff = (b.avgRating || 0) - (a.avgRating || 0);
                    if (avgDiff !== 0) return avgDiff;
                    return (b.count || 0) - (a.count || 0);
                });

            // Category ratings
            const categoryRatings = [];
            const categories = {};
            fallbackData.feedbackAnswers.forEach(fa => {
                const question = fallbackData.questions.find(q => q.id === fa.question_id);
                if (question && question.type === 'star') {
                    if (!categories[question.category]) categories[question.category] = [];
                    categories[question.category].push(parseFloat(fa.answer));
                }
            });
            for (const [category, ratings] of Object.entries(categories)) {
                const avg = ratings.reduce((a, b) => a + b, 0) / ratings.length;
                categoryRatings.push({ category, avgRating: avg, count: ratings.length });
            }
            categoryRatings.sort((a, b) => b.avgRating - a.avgRating);

            const yesNoQuestions = fallbackData.questions.filter(q => q.type === 'yes_no').sort((a, b) => (b.display_order || 0) - (a.display_order || 0));
            const lastYesNoId = yesNoQuestions.length > 0 ? yesNoQuestions[0].id : 'q6';
            const q6Answers = fallbackData.feedbackAnswers.filter(fa => fa.question_id === lastYesNoId);
            const willReturn = q6Answers.filter(a => a.answer === 'Yes').length;
            const willNotReturn = q6Answers.filter(a => a.answer === 'No').length;

            data = {
                totalFeedback: total,
                avgRestaurantRating: avgRest,
                avgServerRating: avgServ,
                bestServer: serverRankings.length > 0 ? {
                    name: serverRankings[0].name,
                    avgRating: serverRankings[0].avgRating || 0,
                    count: serverRankings[0].count
                } : null,
                worstServer: serverRankings.length > 0 ? {
                    name: serverRankings[serverRankings.length - 1].name,
                    avgRating: serverRankings[serverRankings.length - 1].avgRating || 0,
                    count: serverRankings[serverRankings.length - 1].count
                } : null,
                serverRankings,
                categoryRatings,
                willReturn,
                willNotReturn
            };
        }

        res.json(data);

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load reports' });
    }
});

// =============================================
// ADMIN STORAGE ROUTES
// =============================================

app.get('/api/admin/storage', authenticateToken, async (req, res) => {
    try {
        if (!isMongoConnected) {
            return res.json({ 
                connected: false,
                message: 'Not connected to MongoDB',
                fallback: true
            });
        }
        const db = mongoose.connection.db;
        const stats = await db.stats();
        const dataSizeMB = (stats.dataSize / (1024 * 1024)).toFixed(2);
        const indexSizeMB = (stats.indexSize / (1024 * 1024)).toFixed(2);
        const storageSizeMB = (stats.storageSize / (1024 * 1024)).toFixed(2);
        
        res.json({
            connected: true,
            dataSize: dataSizeMB,
            indexSize: indexSizeMB,
            storageSize: storageSizeMB,
            collections: stats.collections,
            objects: stats.objects
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to get storage info' });
    }
});


// =============================================
// CUSTOMER MENU CART / ORDER ROUTES
// =============================================
async function normalizeMenuOrderItems(items){
  if(!Array.isArray(items)||!items.length||items.length>50)throw Object.assign(new Error('Add at least one menu item.'),{status:400});
  const normalized=[];let total=0;
  if(isMongoConnected){
    const db=mongoose.connection.db;
    for(const item of items){
      const id=String(item.productId||'');
      if(!mongoose.Types.ObjectId.isValid(id))throw Object.assign(new Error('Invalid menu item.'),{status:400});
      const p=await db.collection('menu_products').findOne({_id:new mongoose.Types.ObjectId(id),available:{$ne:false}});
      if(!p)throw Object.assign(new Error('One of the selected products is no longer available.'),{status:400});
      const qty=Math.max(1,Math.min(99,Math.floor(Number(item.quantity)||1)));
      normalized.push({product_id:p._id,name:p.name,unit_price:Number(p.price),quantity:qty,line_total:Number(p.price)*qty});total+=Number(p.price)*qty;
    }
  }else{
    for(const item of items){
      const p=(fallbackData.menuProducts||[]).find(x=>String(x.id)===String(item.productId)&&x.available!==false);
      if(!p)throw Object.assign(new Error('One of the selected products is no longer available.'),{status:400});
      const qty=Math.max(1,Math.min(99,Math.floor(Number(item.quantity)||1)));
      normalized.push({product_id:p.id,name:p.name,unit_price:Number(p.price),quantity:qty,line_total:Number(p.price)*qty});total+=Number(p.price)*qty;
    }
  }
  return {normalized,total};
}
function getMenuOrderPageUrl(req, token) {
  const origin = String(req.get('origin') || '');
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    const isCloudflarePages = parsed.protocol === 'https:' &&
      (host === 'pages.dev' || host.endsWith('.pages.dev') ||
       host === 'cloudflarepages.com' || host.endsWith('.cloudflarepages.com'));
    if (isCloudflarePages) return parsed.origin + '/order.html?token=' + encodeURIComponent(token);
  } catch (_) {}
  return 'https://table-voice.pages.dev/order.html?token=' + encodeURIComponent(token);
}

app.post('/api/menu/orders',async(req,res)=>{
  try{
    const {normalized,total}=await normalizeMenuOrderItems(req.body.items);
    const description=String(req.body.description||'').trim().slice(0,1000);
    const publicToken=crypto.randomBytes(24).toString('hex');const now=new Date();let orderId;
    if(isMongoConnected){
      const result=await mongoose.connection.db.collection('menu_orders').insertOne({server_id:null,server_name:'',items:normalized,description,total_amount:total,currency:'RWF',public_token:publicToken,status:'pending',source:'digital_menu',created_at:now,updated_at:now});orderId=String(result.insertedId);
    }else{
      const doc={id:generateId(),server_id:null,server_name:'',items:normalized,description,total_amount:total,currency:'RWF',public_token:publicToken,status:'pending',source:'digital_menu',created_at:now.toISOString(),updated_at:now.toISOString()};
      fallbackData.menuOrders||=[];fallbackData.menuOrders.push(doc);saveFallbackDataToFile();orderId=doc.id;
    }
    const orderUrl=getMenuOrderPageUrl(req,publicToken);
    res.status(201).json({success:true,orderId,publicToken,totalAmount:total,orderUrl});
  }catch(e){console.error('Automatic menu order creation failed:',e);res.status(e.status||500).json({error:e.message||'Could not create the order QR code.'});}
});
app.patch('/api/menu/orders/public/:token',async(req,res)=>{
  try{
    const token=String(req.params.token||'');if(!/^[a-f0-9]{48}$/.test(token))return res.status(404).json({error:'Order not found.'});
    const {normalized,total}=await normalizeMenuOrderItems(req.body.items);
    const description=String(req.body.description||'').trim().slice(0,1000);let order;
    if(isMongoConnected){
      const db=mongoose.connection.db;order=await db.collection('menu_orders').findOne({public_token:token});
      if(!order)return res.status(404).json({error:'Order not found.'});
      if(order.status!=='pending')return res.status(409).json({error:'This order has already been picked up by the restaurant.'});
      await db.collection('menu_orders').updateOne({public_token:token,status:'pending'},{$set:{items:normalized,description,total_amount:total,updated_at:new Date()}});
    }else{
      order=(fallbackData.menuOrders||[]).find(x=>x.public_token===token);
      if(!order)return res.status(404).json({error:'Order not found.'});
      if(order.status!=='pending')return res.status(409).json({error:'This order has already been picked up by the restaurant.'});
      order.items=normalized;order.description=description;order.total_amount=total;order.updated_at=new Date().toISOString();saveFallbackDataToFile();
    }
    res.set('Cache-Control','no-store');res.json({success:true,publicToken:token,totalAmount:total,orderUrl:getMenuOrderPageUrl(req,token)});
  }catch(e){console.error('Automatic menu order update failed:',e);res.status(e.status||500).json({error:e.message||'Could not update the order QR code.'});}
});
app.post('/api/menu/orders/public/:token/complete',async(req,res)=>{
  try{
    const token=String(req.params.token||'');
    if(!/^[a-f0-9]{48}$/.test(token))return res.status(404).json({error:'Order not found.'});
    const now=new Date();
    if(isMongoConnected){
      const db=mongoose.connection.db;
      const order=await db.collection('menu_orders').findOne({public_token:token});
      if(!order)return res.status(404).json({error:'Order not found.'});
      if(order.status==='cancelled')return res.status(409).json({error:'This order was cancelled.'});
      if(order.status!=='completed')await db.collection('menu_orders').updateOne({public_token:token,status:{$ne:'completed'}},{$set:{status:'completed',completed_at:now,updated_at:now}});
    }else{
      const order=(fallbackData.menuOrders||[]).find(x=>x.public_token===token);
      if(!order)return res.status(404).json({error:'Order not found.'});
      if(order.status==='cancelled')return res.status(409).json({error:'This order was cancelled.'});
      if(order.status!=='completed'){order.status='completed';order.completed_at=now.toISOString();order.updated_at=now.toISOString();saveFallbackDataToFile();}
    }
    res.json({success:true,status:'completed',completedAt:now});
  }catch(e){console.error('Order sale confirmation failed:',e);res.status(500).json({error:'Could not confirm this sale.'});}
});
app.get('/api/menu/orders/public/:token', async (req,res)=>{
  try{
    const token=String(req.params.token||'');
    if(!/^[a-f0-9]{48}$/.test(token))return res.status(404).json({error:'Order not found.'});
    let order=null;
    if(isMongoConnected) order=await mongoose.connection.db.collection('menu_orders').findOne({public_token:token});
    else order=(fallbackData.menuOrders||[]).find(x=>x.public_token===token);
    if(!order)return res.status(404).json({error:'This order link is invalid or expired.'});
    res.set('Cache-Control','no-store');
    res.json({serverName:order.server_name||'Any available server',description:order.description||'',items:(order.items||[]).map(x=>({name:x.name,quantity:Number(x.quantity||0),unitPrice:Number(x.unit_price||0),lineTotal:Number(x.line_total||0)})),totalAmount:Number(order.total_amount||0),currency:'RWF',status:order.status||'pending',createdAt:order.created_at});
  }catch(e){console.error('Public order view failed:',e);res.status(500).json({error:'Could not load this order.'});}
});
app.get('/api/admin/menu/orders', authenticateToken, async (req,res)=>{
  try{
    let rows=[];
    if(isMongoConnected) rows=await mongoose.connection.db.collection('menu_orders').find({}).sort({created_at:-1}).toArray();
    else rows=(fallbackData.menuOrders||[]).slice().reverse().slice(0,200);
    res.json(rows.map(o=>({id:String(o._id||o.id),serverName:o.server_name||'Any available server',description:o.description||'',items:(o.items||[]).map(x=>({name:x.name,quantity:x.quantity,unitPrice:x.unit_price,lineTotal:x.line_total})),totalAmount:Number(o.total_amount||0),status:o.status||'pending',createdAt:o.created_at})));
  }catch(e){console.error(e);res.status(500).json({error:'Failed to load menu orders'});}
});
app.delete('/api/admin/menu/orders/completed',authenticateToken,async(req,res)=>{
  try{
    let deletedCount=0;
    if(isMongoConnected){
      const result=await mongoose.connection.db.collection('menu_orders').deleteMany({status:'completed'});
      deletedCount=result.deletedCount||0;
    }else{
      const before=(fallbackData.menuOrders||[]).length;
      fallbackData.menuOrders=(fallbackData.menuOrders||[]).filter(o=>o.status!=='completed');
      deletedCount=before-fallbackData.menuOrders.length;
      saveFallbackDataToFile();
    }
    res.json({success:true,deletedCount});
  }catch(e){console.error('Completed sales deletion failed:',e);res.status(500).json({error:'Could not delete completed sales.'});}
});
app.patch('/api/admin/menu/orders/:id', authenticateToken, async (req,res)=>{
  const status=String(req.body.status||'');
  if(!['pending','accepted','completed','cancelled'].includes(status))return res.status(400).json({error:'Invalid order status.'});
  try{
    if(isMongoConnected){
      const id=req.params.id;if(!mongoose.Types.ObjectId.isValid(id))return res.status(404).json({error:'Order not found.'});
      const r=await mongoose.connection.db.collection('menu_orders').updateOne({_id:new mongoose.Types.ObjectId(id)},{$set:{status,updated_at:new Date()}});
      if(!r.matchedCount)return res.status(404).json({error:'Order not found.'});
    }else{
      const o=(fallbackData.menuOrders||[]).find(x=>String(x.id)===req.params.id);if(!o)return res.status(404).json({error:'Order not found.'});o.status=status;saveFallbackDataToFile();
    }
    res.json({success:true,status});
  }catch(e){console.error(e);res.status(500).json({error:'Failed to update order.'});}
});


async function averaFetchImage(urlText) {
  let url = new URL(urlText);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password) throw Object.assign(new Error('Only public HTTPS image links are accepted.'), {status:400});
    let resolved;
    try { resolved = net.isIP(url.hostname) ? [{address:url.hostname}] : await dns.lookup(url.hostname,{all:true}); }
    catch (_) { throw Object.assign(new Error('Image host could not be reached. Try another link.'),{status:400}); }
    const privateIp = ip => {
      if (net.isIP(ip) === 4) { const p=ip.split('.').map(Number); return p[0]===10||p[0]===127||p[0]===0||p[0]>=224||(p[0]===169&&p[1]===254)||(p[0]===172&&p[1]>=16&&p[1]<=31)||(p[0]===192&&p[1]===168)||(p[0]===100&&p[1]>=64&&p[1]<=127); }
      const x=ip.toLowerCase(); return x==='::'||x==='::1'||x.startsWith('fc')||x.startsWith('fd')||x.startsWith('fe80:')||x.startsWith('::ffff:127.')||x.startsWith('::ffff:10.');
    };
    if (!resolved.length || resolved.some(x=>privateIp(x.address))) throw Object.assign(new Error('That image host is not publicly accessible.'),{status:400});
    let response = await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(18000),headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36','Accept':'image/avif,image/webp,image/apng,image/*,*/*;q=0.8','Accept-Language':'en-US,en;q=0.9','Referer':url.origin+'/'}});
    if([403,429,503].includes(response.status)){
      response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(18000),headers:{'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36','Accept':'*/*','Referer':url.origin+'/'}});
    }
    if ([301,302,303,307,308].includes(response.status)) { const loc=response.headers.get('location'); if(!loc||redirects===3) throw Object.assign(new Error('Too many image redirects.'),{status:400}); url=new URL(loc,url); continue; }
    if(!response.ok) throw Object.assign(new Error('The image website '+url.hostname+' returned HTTP '+response.status+' and blocked Avera from downloading it. Save the picture to your device, then use “Or upload an image from your device”.'),{status:400});
    const declaredType=String(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    const chunks=[];let size=0;
    for await(const chunk of response.body){size+=chunk.length;if(size>8*1024*1024)throw Object.assign(new Error('Images must be 8 MB or smaller.'),{status:413});chunks.push(Buffer.from(chunk));}
    const data=Buffer.concat(chunks);
    const signatures=[
      ['image/jpeg',data.length>2&&data[0]===255&&data[1]===216],
      ['image/png',data.length>8&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))],
      ['image/gif',data.subarray(0,3).toString()==='GIF'],
      ['image/webp',data.length>12&&data.subarray(0,4).toString()==='RIFF'&&data.subarray(8,12).toString()==='WEBP']
    ];
    const detected=signatures.find(([,ok])=>ok);
    if(!detected)throw Object.assign(new Error('The link did not return a supported image file. Try a direct JPG, PNG, WEBP or GIF link, or upload the image from your device.'),{status:400});
    const type=detected[0];
    return {data,type};
  }
  throw Object.assign(new Error('Could not import image.'),{status:400});
}
async function saveAveraImage(data,type,res){
  if(!isMongoConnected)return res.status(503).json({error:'Persistent image storage is unavailable. Try again shortly.'});
  const inserted=await mongoose.connection.db.collection('menu_product_images').insertOne({data,content_type:type,size:data.length,created_at:new Date()});
  return res.status(201).json({image_url:'https://customer-feedback-rev1.onrender.com/api/menu/images/'+inserted.insertedId.toString()});
}
app.post('/api/admin/menu/images/import',authenticateToken,async(req,res)=>{
  try{const link=String(req.body.url||'').trim();if(!link||link.length>2048)return res.status(400).json({error:'Enter a valid image URL.'});const img=await averaFetchImage(link);await saveAveraImage(img.data,img.type,res);}
  catch(e){console.error('Avera image import failed:',e);res.status(e.status||500).json({error:e.message||'Could not store this image.'});}
});
app.post('/api/admin/menu/images/upload',authenticateToken,async(req,res)=>{
  try{
    const match=String(req.body.dataUrl||'').match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if(!match)return res.status(400).json({error:'Choose a valid JPG, PNG, WEBP or GIF image.'});
    const data=Buffer.from(match[2],'base64');
    if(!data.length||data.length>8*1024*1024)return res.status(413).json({error:'Images must be 8 MB or smaller.'});
    const type=match[1];
    const valid=(type==='image/jpeg'&&data[0]===255&&data[1]===216)||(type==='image/png'&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))||(type==='image/gif'&&data.subarray(0,3).toString()==='GIF')||(type==='image/webp'&&data.subarray(0,4).toString()==='RIFF'&&data.subarray(8,12).toString()==='WEBP');
    if(!valid)return res.status(400).json({error:'The selected file is not a valid image.'});
    await saveAveraImage(data,type,res);
  }catch(e){console.error('Avera image upload failed:',e);res.status(500).json({error:'Could not store this image.'});}
});
app.get('/api/menu/images/:id',async(req,res)=>{
  try{
    if(!isMongoConnected||!mongoose.Types.ObjectId.isValid(req.params.id))return res.status(404).end();
    const img=await mongoose.connection.db.collection('menu_product_images').findOne({_id:new mongoose.Types.ObjectId(req.params.id)});
    if(!img)return res.status(404).end();
    const data=img.data&&typeof img.data.value==='function'?Buffer.from(img.data.value(true)):Buffer.from(img.data&&img.data.buffer?img.data.buffer:img.data);
    res.set({'Content-Type':img.content_type,'Content-Length':String(data.length),'Cache-Control':'public, max-age=31536000, immutable','X-Content-Type-Options':'nosniff'});
    res.end(data);
  }catch(e){console.error('Avera image read failed:',e);res.status(500).end();}
});

// Avera digital menu API. Public reads; admin-only writes.
function menuPublicShape(doc) { return { id: String(doc._id || doc.id), name: doc.name, description: doc.description || '', price: Number(doc.price || 0), category_id: String(doc.category_id || ''), image_url: doc.image_url || '', available: doc.available !== false }; }
function menuIdFilter(id) { return mongoose.Types.ObjectId.isValid(id) ? { _id: new mongoose.Types.ObjectId(id) } : { _id: id }; }
app.get('/api/menu/categories', async (req,res) => { res.set('Cache-Control','no-store, no-cache, must-revalidate'); try { const rows=isMongoConnected?await mongoose.connection.db.collection('menu_categories').find({}).sort({name:1}).toArray():(fallbackData?.menuCategories||[]); res.json(rows.filter(x=>x.visible!==false).map(x=>({id:String(x._id||x.id),name:String(x.name||''),description:x.description||''})).filter(x=>x.id&&x.name.trim())); } catch(e){console.error('Public menu categories error:',e);res.status(500).json({error:'Failed to load categories'});} });
app.get('/api/menu/products', async (req,res) => { res.set('Cache-Control','no-store, no-cache, must-revalidate'); try { const filter={available:{$ne:false}}; if(req.query.category)filter.category_id=String(req.query.category); const rows=isMongoConnected?await mongoose.connection.db.collection('menu_products').find(filter).sort({name:1}).toArray():(fallbackData?.menuProducts||[]).filter(x=>x.available!==false&&(!req.query.category||String(x.category_id)===String(req.query.category))); res.json(rows.map(menuPublicShape)); } catch(e){console.error(e);res.status(500).json({error:'Failed to load products'});} });
app.get('/api/admin/menu/categories',authenticateToken,async(req,res)=>{try{const rows=isMongoConnected?await mongoose.connection.db.collection('menu_categories').find({}).sort({name:1}).toArray():(fallbackData?.menuCategories||[]);res.json(rows.map(x=>({id:String(x._id||x.id),name:x.name,description:x.description||'',active:x.active!==false})));}catch(e){console.error(e);res.status(500).json({error:'Failed to load categories'});}});
app.post('/api/admin/menu/categories',authenticateToken,async(req,res)=>{const name=String(req.body.name||'').trim();if(!name)return res.status(400).json({error:'Category name is required'});try{const d={name,description:String(req.body.description||'').trim(),active:true,created_at:new Date(),updated_at:new Date()};if(isMongoConnected){const r=await mongoose.connection.db.collection('menu_categories').insertOne(d);d._id=r.insertedId;}else{d.id=generateId();fallbackData.menuCategories||=[];fallbackData.menuCategories.push(d);saveFallbackDataToFile();}res.status(201).json({id:String(d._id||d.id),name:d.name,description:d.description,active:true});}catch(e){console.error(e);res.status(500).json({error:'Failed to create category'});}});
app.put('/api/admin/menu/categories/:id',authenticateToken,async(req,res)=>{const name=String(req.body.name||'').trim();if(!name)return res.status(400).json({error:'Category name is required'});try{const u={name,description:String(req.body.description||'').trim(),updated_at:new Date()};if(isMongoConnected){const r=await mongoose.connection.db.collection('menu_categories').findOneAndUpdate(menuIdFilter(req.params.id),{$set:u},{returnDocument:'after'});if(!r.value)return res.status(404).json({error:'Category not found'});res.json({id:String(r.value._id),name:r.value.name,description:r.value.description||'',active:r.value.active!==false});}else{const x=(fallbackData.menuCategories||[]).find(v=>String(v.id)===req.params.id);if(!x)return res.status(404).json({error:'Category not found'});Object.assign(x,u);saveFallbackDataToFile();res.json({id:x.id,name:x.name,description:x.description,active:x.active!==false});}}catch(e){console.error(e);res.status(500).json({error:'Failed to update category'});}});
app.delete('/api/admin/menu/categories/:id',authenticateToken,async(req,res)=>{try{if(isMongoConnected){const db=mongoose.connection.db,id=req.params.id;const cat=await db.collection('menu_categories').findOne(menuIdFilter(id));if(!cat)return res.status(404).json({error:'Category not found'});let linked=await db.collection('menu_products').countDocuments({category_id:id});if(mongoose.Types.ObjectId.isValid(id))linked+=await db.collection('menu_products').countDocuments({category_id:new mongoose.Types.ObjectId(id)});if(linked)return res.status(409).json({error:'Move or delete products in this category first.'});await db.collection('menu_categories').deleteOne(menuIdFilter(id));}else{const rows=fallbackData.menuCategories||[],idx=rows.findIndex(x=>String(x.id)===req.params.id);if(idx<0)return res.status(404).json({error:'Category not found'});if((fallbackData.menuProducts||[]).some(x=>String(x.category_id)===req.params.id))return res.status(409).json({error:'Move or delete products in this category first.'});rows.splice(idx,1);saveFallbackDataToFile();}res.json({success:true});}catch(e){console.error(e);res.status(500).json({error:'Failed to delete category'});}});
app.get('/api/admin/menu/products',authenticateToken,async(req,res)=>{res.set('Cache-Control','no-store, no-cache, must-revalidate');try{const rows=isMongoConnected?await mongoose.connection.db.collection('menu_products').find({}).sort({name:1}).toArray():(fallbackData?.menuProducts||[]);res.json(rows.map(menuPublicShape));}catch(e){console.error(e);res.status(500).json({error:'Failed to load products'});}});
app.post('/api/admin/menu/products',authenticateToken,async(req,res)=>{const name=String(req.body.name||'').trim(),price=Number(req.body.price),category_id=String(req.body.category_id||'').trim(),image_url=String(req.body.image_url||'').trim();if(!name||!Number.isFinite(price)||price<0||!category_id||!/^https:\/\//i.test(image_url))return res.status(400).json({error:'A product name, valid price, category and HTTPS product image are required. Products without images cannot be saved.'});try{const d={name,price,category_id,description:String(req.body.description||'').trim(),image_url,available:req.body.available!==false,created_at:new Date(),updated_at:new Date()};if(isMongoConnected){const db=mongoose.connection.db;if(!await db.collection('menu_categories').findOne(menuIdFilter(category_id)))return res.status(400).json({error:'Choose an existing category.'});if(await db.collection('menu_products').findOne({image_url}))return res.status(409).json({error:'That image is already assigned to another product. Choose a different image.'});const r=await db.collection('menu_products').insertOne(d);d._id=r.insertedId;}else{if(!(fallbackData.menuCategories||[]).some(x=>String(x.id)===category_id))return res.status(400).json({error:'Choose an existing category.'});if((fallbackData.menuProducts||[]).some(x=>String(x.image_url||'').trim()===image_url))return res.status(409).json({error:'That image is already assigned to another product. Choose a different image.'});d.id=generateId();fallbackData.menuProducts||=[];fallbackData.menuProducts.push(d);saveFallbackDataToFile();}res.status(201).json(menuPublicShape(d));}catch(e){console.error(e);res.status(500).json({error:'Failed to create product'});}});
app.put('/api/admin/menu/products/:id',authenticateToken,async(req,res)=>{const name=String(req.body.name||'').trim(),price=Number(req.body.price),category_id=String(req.body.category_id||'').trim(),image_url=String(req.body.image_url||'').trim();if(!name||!Number.isFinite(price)||price<0||!category_id||!/^https:\/\//i.test(image_url))return res.status(400).json({error:'A product name, valid price, category and HTTPS product image are required. Products without images cannot be saved.'});try{const u={name,price,category_id,description:String(req.body.description||'').trim(),image_url,available:req.body.available!==false,updated_at:new Date()};if(isMongoConnected){const db=mongoose.connection.db;if(!await db.collection('menu_categories').findOne(menuIdFilter(category_id)))return res.status(400).json({error:'Choose an existing category.'});if(await db.collection('menu_products').findOne({image_url,_id:{$ne:mongoose.Types.ObjectId.isValid(req.params.id)?new mongoose.Types.ObjectId(req.params.id):req.params.id}}))return res.status(409).json({error:'That image is already assigned to another product. Choose a different image.'});const r=await db.collection('menu_products').findOneAndUpdate(menuIdFilter(req.params.id),{$set:u},{returnDocument:'after'});if(!r.value)return res.status(404).json({error:'Product not found'});res.json(menuPublicShape(r.value));}else{const x=(fallbackData.menuProducts||[]).find(v=>String(v.id)===req.params.id);if(!x)return res.status(404).json({error:'Product not found'});if((fallbackData.menuProducts||[]).some(v=>String(v.id)!==req.params.id&&String(v.image_url||'').trim()===image_url))return res.status(409).json({error:'That image is already assigned to another product. Choose a different image.'});Object.assign(x,u);saveFallbackDataToFile();res.json(menuPublicShape(x));}}catch(e){console.error(e);res.status(500).json({error:'Failed to update product'});}});
app.delete('/api/admin/menu/products/:id',authenticateToken,async(req,res)=>{try{if(isMongoConnected){const r=await mongoose.connection.db.collection('menu_products').deleteOne(menuIdFilter(req.params.id));if(!r.deletedCount)return res.status(404).json({error:'Product not found'});}else{const rows=fallbackData.menuProducts||[],idx=rows.findIndex(x=>String(x.id)===req.params.id);if(idx<0)return res.status(404).json({error:'Product not found'});rows.splice(idx,1);saveFallbackDataToFile();}res.json({success:true});}catch(e){console.error(e);res.status(500).json({error:'Failed to delete product'});}});
app.patch('/api/admin/menu/products/:id/publish',authenticateToken,async(req,res)=>{try{const available=req.body.available===true;if(isMongoConnected){const products=mongoose.connection.db.collection('menu_products');const product=await products.findOne(menuIdFilter(req.params.id));if(!product)return res.status(404).json({error:'Product not found'});if(available&&!/^https:\/\//i.test(String(product.image_url||'')))return res.status(400).json({error:'Add a product image before publishing.'});await products.updateOne({_id:product._id},{$set:{available,updated_at:new Date()}});}else{const p=(fallbackData.menuProducts||[]).find(x=>String(x.id)===req.params.id);if(!p)return res.status(404).json({error:'Product not found'});if(available&&!/^https:\/\//i.test(String(p.image_url||'')))return res.status(400).json({error:'Add a product image before publishing.'});p.available=available;p.updated_at=new Date();saveFallbackDataToFile();}res.json({success:true,available});}catch(e){console.error(e);res.status(500).json({error:'Failed to publish product'});}});
app.post('/api/admin/menu/products/publish-all',authenticateToken,async(req,res)=>{try{let changed=0,total=0,visible=0;if(isMongoConnected){const products=mongoose.connection.db.collection('menu_products');const validImage={image_url:/^https:\/\//i};const result=await products.updateMany({available:{$ne:true},...validImage},{$set:{available:true,updated_at:new Date()}});changed=result.modifiedCount||0;total=await products.countDocuments({});visible=await products.countDocuments({available:{$ne:false},...validImage});}else{const rows=fallbackData.menuProducts||[];for(const p of rows){if(/^https:\/\//i.test(String(p.image_url||''))&&p.available!==true){p.available=true;p.updated_at=new Date();changed++;}}for(const p of rows){if(!/^https:\/\//i.test(String(p.image_url||'')))p.available=false;}saveFallbackDataToFile();total=rows.length;visible=rows.filter(p=>p.available!==false&&/^https:\/\//i.test(String(p.image_url||''))).length;}res.json({success:true,published:visible,changed,total,visible,message:visible+' products with images are currently available to customers.'});}catch(e){console.error(e);res.status(500).json({error:'Failed to publish menu products'});}});

// Idempotently populate the live menu with the complete Avera starter catalogue.
 // Existing products are preserved; only missing catalogue entries are inserted.
async function findAveraProductImage(product, usedImageUrls = new Set()) {
  // Commons often has useful food photographs below Full-HD resolution.
  // Requiring 1000x650 excluded most legitimate images and left the menu nearly empty.
  const cleanName = String(product.name || '').replace(/[()]/g,' ').trim();
  const queries = [
    cleanName + ' filetype:bitmap',
    cleanName + ' ' + String(product.category || '') + ' filetype:bitmap',
    cleanName + ' dish food filetype:bitmap'
  ];
  for (const searchTerm of queries) {
    const endpoint = new URL('https://commons.wikimedia.org/w/api.php');
    endpoint.search = new URLSearchParams({
      action:'query', generator:'search', gsrsearch:searchTerm,
      gsrnamespace:'6', gsrlimit:'30', prop:'imageinfo',
      iiprop:'url|size|mime', iiurlwidth:'1200',
      format:'json', formatversion:'2', origin:'*'
    }).toString();
    try {
      const response = await fetch(endpoint, {
        headers:{'User-Agent':'AveraRestaurantMenu/1.1 (menu image search; contact: support@avera.example)','Accept':'application/json'},
        signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) continue;
      const data = await response.json();
      const pages = Array.isArray(data.query?.pages) ? data.query.pages : Object.values(data.query?.pages || {});
      const candidates = pages
        .filter(page => /\.(jpe?g|png|webp)$/i.test(page.title || ''))
        .map(page => page.imageinfo?.[0])
        .filter(info => info && Number(info.width) >= 400 && Number(info.height) >= 250 && (!info.mime || /^image\/(jpeg|png|webp)$/i.test(info.mime)))
        .map(info => info.thumburl || info.url)
        .filter(url => url && /^https:\/\//i.test(url) && !usedImageUrls.has(url));
      if (candidates.length) return candidates[0];
    } catch (error) {
      console.warn('Image lookup failed for', product.name, error.message);
    }
  }
  return '';
}

async function seedAveraMenuCatalogue() {
  const catalogue = require('./data/avera-restaurant-catalogue');
  const now = new Date();
  const legacySharedImages = new Set([
    'https://images.unsplash.com/photo-1540189549336-e6e99c3679fe?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1550547660-d9450f859349?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1544145945-f90425340c7e?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1535958636474-b021ee887b13?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1513558161293-cdaf765edfd4?auto=format&fit=crop&w=2000&q=85',
    'https://images.unsplash.com/photo-1578985545062-69928b1d9587?auto=format&fit=crop&w=2000&q=85'
  ]);
  if (!isMongoConnected && process.env.NODE_ENV === 'production') throw new Error('MongoDB is required to seed the production menu.');
  const db = isMongoConnected ? mongoose.connection.db : null;
  const categories = isMongoConnected ? db.collection('menu_categories') : null;
  const products = isMongoConnected ? db.collection('menu_products') : null;
  const rows = isMongoConnected ? await products.find({}).toArray() : (fallbackData.menuProducts ||= []);
  const byName = new Map(rows.map(p=>[String(p.name||'').trim().toLowerCase(),p]));
  const categoryRows = isMongoConnected ? await categories.find({}).toArray() : (fallbackData.menuCategories ||= []);
  const categoryMap = new Map(categoryRows.map(c => [String(c.name||'').trim().toLowerCase(),String(c._id||c.id)]));
  // Reserve images used by non-catalogue products so catalogue items cannot reuse them.
  const catalogueNames = new Set(catalogue.map(x=>x.name.trim().toLowerCase()));
  const used = new Set(rows.filter(p=>!catalogueNames.has(String(p.name||'').trim().toLowerCase()) && /^https:\/\//i.test(String(p.image_url||''))).map(p=>String(p.image_url).trim()));
  let inserted=0, updatedImages=0, missingImages=0, duplicateImagesReplaced=0, hiddenWithoutImages=0;
  for (const item of catalogue) {
    const existing=byName.get(item.name.trim().toLowerCase());
    const current=String(existing?.image_url||'').trim();
    const duplicate=!!current && used.has(current);
    let image=(!current || duplicate || legacySharedImages.has(current) || !/^https:\/\//i.test(current)) ? '' : current;
    if (duplicate) duplicateImagesReplaced++;
    if (image) used.add(image);
    if (!image) {
      image=await findAveraProductImage(item,used);
      if (image) used.add(image);
    }
    if (!image) {
      missingImages++;
      // Missing artwork must never unpublish or delete a product. The menu UI
      // already supports a branded image placeholder for products without art.
      // Restore only products that this older seeder explicitly hid.
      if (existing?.avera_hidden_missing_image === true) {
        if (isMongoConnected) await products.updateOne(
          { _id: existing._id },
          { $set: { available: true, updated_at: now }, $unset: { avera_hidden_missing_image: '' } }
        );
        else { existing.available = true; delete existing.avera_hidden_missing_image; }
      }
      continue;
    }
    const key=item.category.trim().toLowerCase();
    if (!categoryMap.has(key)) {
      const doc={name:item.category,description:item.categoryDescription,active:true,created_at:now,updated_at:now};
      if (isMongoConnected) { const r=await categories.insertOne(doc); categoryMap.set(key,String(r.insertedId)); }
      else { doc.id=generateId(); fallbackData.menuCategories.push(doc); categoryMap.set(key,String(doc.id)); }
    }
    if (existing) {
      const update={image_url:image,updated_at:now};
      if (existing.avera_hidden_missing_image===true) update.available=true;
      if (isMongoConnected) await products.updateOne({_id:existing._id},{$set:update,$unset:{avera_hidden_missing_image:''}});
      else { Object.assign(existing,update); delete existing.avera_hidden_missing_image; }
      if (image !== current) updatedImages++;
      continue;
    }
    const doc={name:item.name.trim(),description:item.description,price:item.price,
      category_id:categoryMap.get(key),image_url:image,available:true,created_at:now,updated_at:now};
    if (isMongoConnected) await products.insertOne(doc);
    else { doc.id=generateId(); fallbackData.menuProducts.push(doc); }
    inserted++;
  }
  // Never delete menu products during a catalogue/image refresh. Product
  // records are durable business data; missing artwork is handled by the UI.
  const removedWithoutImages = 0;
  const report={inserted,updatedImages,duplicateImagesReplaced,missingImages,hiddenWithoutImages,removedWithoutImages,total:catalogue.length};
  console.log('Avera image-only catalogue refresh:',report);
  return report;
}

// Manual retry endpoint. It is idempotent and writes directly to MongoDB.
app.post('/api/admin/menu/import-starter-catalogue', authenticateToken, async (req,res) => {
  res.status(410).json({error:'The demo starter catalogue has been retired. Add your own products from Menu Management.'});
});

// =============================================
// PDF REPORTS ROUTES
// =============================================
// SETTINGS ROUTES
// =============================================

// Get settings
app.get('/api/settings', authenticateToken, async (req, res) => {
    try {
        let settings = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            settings = await db.collection('settings').findOne({});
            if (!settings) {
                settings = {
                    restaurant_name: 'My Restaurant',
                    description: 'Welcome to our restaurant!',
                    include_server_rating: true,
                    include_comment: true
                };
            }
        } else {
            settings = fallbackData.settings;
        }
        res.json(settings);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to load settings' });
    }
});

// Update settings
app.put('/api/settings', authenticateToken, async (req, res) => {
    const { restaurantName, description, includeServerRating, includeComment } = req.body;

    try {
        let settings = null;
        if (isMongoConnected) {
            const db = mongoose.connection.db;
            const updateData = { updated_at: new Date() };
            if (restaurantName !== undefined) updateData.restaurant_name = restaurantName;
            if (description !== undefined) updateData.description = description;
            if (includeServerRating !== undefined) updateData.include_server_rating = includeServerRating;
            if (includeComment !== undefined) updateData.include_comment = includeComment;

            const result = await db.collection('settings').findOneAndUpdate(
                {},
                { $set: updateData },
                { upsert: true, returnDocument: 'after' }
            );
            settings = result.value || updateData;
        } else {
            if (restaurantName !== undefined) fallbackData.settings.restaurant_name = restaurantName;
            if (description !== undefined) fallbackData.settings.description = description;
            if (includeServerRating !== undefined) fallbackData.settings.include_server_rating = includeServerRating;
            if (includeComment !== undefined) fallbackData.settings.include_comment = includeComment;
            fallbackData.settings.updated_at = new Date();
            settings = fallbackData.settings;
            saveFallbackDataToFile();
        }

        res.json(settings);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update settings' });
    }
});

// =============================================
// PDF REPORTS ROUTES
// =============================================

// Helper to get common report data
async function getReportData() {
    let data = {};
    if (isMongoConnected) {
        const db = mongoose.connection.db;
        const [
            totalFeedback,
            avgRestaurant,
            avgServer,
            positive,
            negative,
            totalWithRating,
            customerDocs,
            allFeedback,
            serverDocs,
            questionDocs,
            feedbackAnswersDocs
        ] = await Promise.all([
            db.collection('feedback').countDocuments(),
            db.collection('feedback').aggregate([
                { $match: { overall_rating: { $ne: null } } },
                { $group: { _id: null, avg: { $avg: '$overall_rating' } } }
            ]).toArray(),
            db.collection('feedback').aggregate([
                { $match: { server_rating: { $ne: null } } },
                { $group: { _id: null, avg: { $avg: '$server_rating' } } }
            ]).toArray(),
            db.collection('feedback').countDocuments({ overall_rating: { $gte: 4 } }),
            db.collection('feedback').countDocuments({ overall_rating: { $lte: 2 } }),
            db.collection('feedback').countDocuments({ overall_rating: { $ne: null } }),
            db.collection('customers').find({}).sort({ created_at: -1 }).toArray(),
            db.collection('feedback').find({}).sort({ created_at: -1 }).toArray(),
            db.collection('servers').find({}).sort({ created_at: 1 }).toArray(),
            db.collection('questions').find({}).sort({ display_order: 1 }).toArray(),
            db.collection('feedbackanswers').find({}).sort({ created_at: 1 }).toArray()
        ]);

        const serverRankings = await db.collection('feedback').aggregate([
            { $group: { _id: '$server_id', count: { $sum: 1 }, totalStars: { $sum: '$server_rating' }, avgRating: { $avg: '$server_rating' } } },
            { $lookup: { from: 'servers', localField: '_id', foreignField: '_id', as: 'server' } },
            { $unwind: '$server' },
            { $match: { 'server.status': 'active' } },
            { $sort: { totalStars: -1, avgRating: -1, count: -1 } }
        ]).toArray();

        const categoryRatings = await db.collection('feedbackanswers').aggregate([
            { $lookup: { from: 'questions', localField: 'question_id', foreignField: '_id', as: 'question' } },
            { $unwind: '$question' },
            { $match: { 'question.type': 'star' } },
            { $group: { _id: '$question.category', avgRating: { $avg: { $toDouble: '$answer' } }, count: { $sum: 1 } } },
            { $sort: { avgRating: -1 } }
        ]).toArray();

        const yesNoQuestion = await db.collection('questions').find({ type: 'yes_no' }).sort({ display_order: -1 }).limit(1).toArray();
        const returnQuestion = yesNoQuestion[0] || null;
        const yesNoAnswers = returnQuestion ? await db.collection('feedbackanswers').find({ question_id: returnQuestion._id }).toArray() : [];
        const willReturn = yesNoAnswers.filter(a => a.answer === 'Yes').length;
        const willNotReturn = yesNoAnswers.filter(a => a.answer === 'No').length;

        const serverMap = {};
        serverDocs.forEach(s => {
            serverMap[s._id.toString()] = s.name;
        });

        const questionMap = {};
        questionDocs.forEach(q => {
            questionMap[q._id.toString()] = q;
        });

        const feedbackRows = allFeedback.map(f => {
            const answers = feedbackAnswersDocs.filter(a => a.feedback_id.toString() === f._id.toString());
            const questionsAnswered = answers.map(a => {
                const q = questionMap[a.question_id.toString()];
                return {
                    question: q ? q.text : 'Answer',
                    answer: a.answer || ''
                };
            });
            return {
                id: f._id.toString(),
                serverName: serverMap[f.server_id.toString()] || 'Unknown',
                customerName: f.customer_name || 'Anonymous',
                customerEmail: f.customer_email || '',
                customerPhone: f.customer_phone || '',
                overallRating: f.overall_rating || 0,
                serverRating: f.server_rating || 0,
                comment: f.comment || '',
                createdAt: f.created_at || new Date(),
                answers: questionsAnswered,
                recommendation: questionsAnswered.find(a => a.question.toLowerCase().includes('return'))?.answer || ''
            };
        });

        data = {
            totalFeedback,
            avgRestaurant: avgRestaurant.length > 0 ? avgRestaurant[0].avg : 0,
            avgServer: avgServer.length > 0 ? avgServer[0].avg : 0,
            positive,
            negative,
            totalWithRating: totalWithRating || 1,
            willReturn,
            willNotReturn,
            serverRankings: serverRankings.map(s => ({
                name: s.server.name,
                count: s.count,
                totalStars: s.totalStars || 0,
                avgRating: s.avgRating || 0
            })),
            categoryRatings: categoryRatings.map(c => ({
                category: c._id || 'Uncategorized',
                avgRating: c.avgRating || 0,
                count: c.count
            })),
            customers: customerDocs.map(c => ({
                name: c.name || 'Unknown',
                email: c.email || '',
                phone: c.phone || '',
                createdAt: c.created_at || new Date()
            })),
            recentFeedback: feedbackRows.slice(0, 50),
            feedback: feedbackRows,
            servers: serverDocs.map(s => ({
                name: s.name,
                status: s.status,
                createdAt: s.created_at || new Date() 
            }))
        };
    } else {
        const fb = fallbackData.feedback;
        const total = fb.length;
        const totalWithRating = fb.filter(f => f.overall_rating !== null).length || 1;
        const avgRest = totalWithRating > 0 ? fb.reduce((a, b) => a + (b.overall_rating || 0), 0) / totalWithRating : 0;
        const avgServ = fb.filter(f => f.server_rating !== null).length > 0 ?
            fb.reduce((a, b) => a + (b.server_rating || 0), 0) / fb.filter(f => f.server_rating !== null).length : 0;
        const positive = fb.filter(f => f.overall_rating >= 4).length;
        const negative = fb.filter(f => f.overall_rating <= 2).length;

        const serverRankings = fallbackData.servers
            .filter(s => s.status === 'active')
            .map(s => {
                const reviews = fb.filter(f => f.server_id === s.id && f.server_rating !== null);
                const totalStars = reviews.reduce((a, b) => a + (b.server_rating || 0), 0);
                const avg = reviews.length > 0 ? totalStars / reviews.length : 0;
                return { name: s.name, count: reviews.length, totalStars: totalStars, avgRating: avg };
            })
            .filter(s => s.count > 0)
            .sort((a, b) => {
                const starsDiff = (b.totalStars || 0) - (a.totalStars || 0);
                if (starsDiff !== 0) return starsDiff;
                const avgDiff = (b.avgRating || 0) - (a.avgRating || 0);
                if (avgDiff !== 0) return avgDiff;
                return (b.count || 0) - (a.count || 0);
            });

        const categoryRatings = [];
        const categories = {};
        fallbackData.feedbackAnswers.forEach(fa => {
            const question = fallbackData.questions.find(q => q.id === fa.question_id);
            if (question && question.type === 'star') {
                if (!categories[question.category]) categories[question.category] = [];
                categories[question.category].push(parseFloat(fa.answer));
            }
        });
        for (const [category, ratings] of Object.entries(categories)) {
            const avg = ratings.reduce((a, b) => a + b, 0) / ratings.length;
            categoryRatings.push({ category, avgRating: avg, count: ratings.length });
        }
        categoryRatings.sort((a, b) => b.avgRating - a.avgRating);

        const yesNoQuestions = fallbackData.questions.filter(q => q.type === 'yes_no').sort((a, b) => (b.display_order || 0) - (a.display_order || 0));
        const returnQuestion = yesNoQuestions[0] || null;
        const willReturn = returnQuestion ? fallbackData.feedbackAnswers.filter(fa => fa.question_id === returnQuestion.id && fa.answer === 'Yes').length : 0;
        const willNotReturn = returnQuestion ? fallbackData.feedbackAnswers.filter(fa => fa.question_id === returnQuestion.id && fa.answer === 'No').length : 0;

        const feedbackRows = fb.map(f => {
            const answers = fallbackData.feedbackAnswers.filter(a => a.feedback_id === f.id).map(a => {
                const q = fallbackData.questions.find(question => question.id === a.question_id);
                return { question: q ? q.text : 'Answer', answer: a.answer || '' };
            });
            return {
                id: f.id,
                serverName: fallbackData.servers.find(s => s.id === f.server_id)?.name || 'Unknown',
                customerName: f.customer_name || 'Anonymous',
                customerEmail: f.customer_email || '',
                customerPhone: f.customer_phone || '',
                overallRating: f.overall_rating || 0,
                serverRating: f.server_rating || 0,
                comment: f.comment || '',
                createdAt: f.created_at || new Date(),
                answers,
                recommendation: answers.find(a => a.question.toLowerCase().includes('return'))?.answer || ''
            };
        });

        data = {
            totalFeedback: total,
            avgRestaurant: avgRest,
            avgServer: avgServ,
            positive,
            negative,
            totalWithRating,
            willReturn,
            willNotReturn,
            serverRankings,
            categoryRatings,
            customers: fallbackData.customers.map(c => ({
                name: c.name || 'Unknown',
                email: c.email || '',
                phone: c.phone || '',
                createdAt: c.created_at || new Date()
            })),
            feedback: feedbackRows,
            recentFeedback: feedbackRows.slice(0, 50),
            servers: fallbackData.servers.map(s => ({
                name: s.name,
                status: s.status,
                createdAt: s.created_at || new Date()
            }))
        };
    }
    return data;
}

function drawBarChart(doc, items, x, y, width, height, color) {
    const maxValue = Math.max(...items.map(item => item.value || 0), 1);
    const chartHeight = height;
    const barGap = 12;
    const barWidth = items.length > 0 ? (width - (items.length - 1) * barGap) / items.length : 0;

    doc.lineWidth(1).strokeColor('#dfeaf8');
    for (let i = 0; i <= 4; i++) {
        const lineY = y + (chartHeight / 4) * i;
        doc.moveTo(x, lineY).lineTo(x + width, lineY).stroke();
    }

    items.forEach((item, index) => {
        const barHeight = Math.max((item.value / maxValue) * chartHeight, item.value > 0 ? 8 : 0);
        const xPos = x + index * (barWidth + barGap);
        const yPos = y + chartHeight - barHeight;

        doc.fillColor(color).rect(xPos, yPos, barWidth, barHeight).fill();
        doc.fillColor('#1e293b').fontSize(7).text(String(item.label || ''), xPos, y + chartHeight + 8, { width: barWidth, align: 'center' });
        doc.fillColor('#475569').fontSize(7).text(String(item.value || 0), xPos, Math.max(yPos - 18, 12), { width: barWidth, align: 'center' });
    });
}

function drawTable(doc, headers, rows, startX, startY, colWidth, rowHeight, headerFill) {
    const tableWidth = headers.reduce((sum, _, idx) => sum + colWidth[idx], 0);
    doc.fillColor(headerFill).rect(startX, startY, tableWidth, rowHeight).fill();
    doc.fillColor('#ffffff').fontSize(8).font('Helvetica-Bold');
    headers.forEach((header, idx) => {
        const xPos = startX + headers.slice(0, idx).reduce((sum, _, innerIdx) => sum + colWidth[innerIdx], 0);
        doc.text(header, xPos + 5, startY + 5, { width: colWidth[idx] - 8, align: 'left' });
    });

    let currentY = startY + rowHeight;
    doc.font('Helvetica').fillColor('#111827');
    rows.forEach((row, rowIndex) => {
        const fillColor = rowIndex % 2 === 0 ? '#f8fbff' : '#ffffff';
        doc.fillColor(fillColor).rect(startX, currentY, tableWidth, rowHeight).fill();
        row.forEach((cell, idx) => {
            const xPos = startX + headers.slice(0, idx).reduce((sum, _, innerIdx) => sum + colWidth[innerIdx], 0);
            const text = String(cell || '');
            doc.fillColor('#111827').fontSize(7).text(text, xPos + 5, currentY + 5, { width: colWidth[idx] - 8, align: 'left' });
        });
        currentY += rowHeight;
    });
}

function generatePDFBuffer(data, title) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ margin: 0, size: 'A4' });
        const chunks = [];
        doc.on('data', chunk => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const blue = '#1d4ed8';
        const lightBlue = '#eff6ff';
        const white = '#ffffff';
        const text = '#0f172a';
        const muted = '#475569';

        doc.fillColor(blue).rect(0, 0, 595, 78).fill();
        doc.fillColor(white).fontSize(22).font('Helvetica-Bold').text(title, 50, 24);
        doc.fillColor('#dbeafe').fontSize(9).font('Helvetica').text('Generated: ' + new Date().toLocaleString(), 50, 52);

        const returnRate = data.totalFeedback ? (((data.willReturn || 0) / data.totalFeedback) * 100) : 0;
        const metrics = [
            { label: 'Feedback', value: String(data.totalFeedback || 0), tone: '#2563eb' },
            { label: 'Avg Food', value: `${(data.avgRestaurant || 0).toFixed(1)}/5`, tone: '#3b82f6' },
            { label: 'Avg Service', value: `${(data.avgServer || 0).toFixed(1)}/5`, tone: '#60a5fa' },
            { label: 'Return', value: `${returnRate.toFixed(0)}%`, tone: '#10b981' }
        ];

        let metricX = 50;
        metrics.forEach((metric) => {
            doc.fillColor('#f8fbff').rect(metricX, 100, 120, 56).fill();
            doc.fillColor(metric.tone).fontSize(8).font('Helvetica-Bold').text(metric.label.toUpperCase(), metricX + 10, 112);
            doc.fillColor(text).fontSize(20).font('Helvetica-Bold').text(metric.value, metricX + 10, 124);
            metricX += 130;
        });

        doc.fillColor(text).fontSize(16).font('Helvetica-Bold').text('Overview', 50, 180);
        doc.fillColor(muted).fontSize(11).font('Helvetica').text(`Positive feedback: ${data.positive || 0}  |  Negative feedback: ${data.negative || 0}  |  Rated entries: ${data.totalWithRating || 0}`, 50, 205);

        doc.fillColor(lightBlue).rect(50, 230, 495, 150).fill();
        doc.fillColor(text).fontSize(12).font('Helvetica-Bold').text('Server Rankings', 70, 248);
        const rankingRows = (data.serverRankings || []).slice(0, 5).map((s, idx) => [
            String(idx + 1), s.name, `${(s.avgRating || 0).toFixed(1)} / 5`, `${s.count || 0}`
        ]);
        if (rankingRows.length) {
            drawTable(doc, ['#', 'Server', 'Avg', 'Reviews'], rankingRows, 70, 270, [30, 180, 90, 70], 20, '#2563eb');
        } else {
            doc.fillColor(muted).fontSize(10).text('No ranking data available', 70, 270);
        }

        doc.fillColor(lightBlue).rect(50, 390, 495, 150).fill();
        doc.fillColor(text).fontSize(12).font('Helvetica-Bold').text('Category Ratings', 70, 408);
        const categoryChart = (data.categoryRatings || []).slice(0, 6).map(item => ({ label: item.category ? item.category.substring(0, 9) : 'Other', value: Number(item.avgRating || 0) }));
        if (categoryChart.length) {
            drawBarChart(doc, categoryChart, 70, 432, 230, 80, '#2563eb');
        }
        const categoryRows = (data.categoryRatings || []).slice(0, 6).map((c, idx) => [
            String(idx + 1), c.category || 'Uncategorized', `${(c.avgRating || 0).toFixed(1)}`, `${c.count || 0}`
        ]);
        drawTable(doc, ['#', 'Category', 'Avg', 'Resp'], categoryRows, 315, 432, [24, 110, 55, 45], 16, '#1d4ed8');

        let yPos = 560;
        if ((data.customers || []).length) {
            doc.fillColor(text).fontSize(16).font('Helvetica-Bold').text('Customer List', 50, yPos);
            yPos += 24;
            const customerRows = (data.customers || []).slice(0, 12).map((customer, idx) => [
                String(idx + 1), customer.name || 'Unknown', customer.email || '-', customer.phone || '-'
            ]);
            drawTable(doc, ['#', 'Name', 'Email', 'Phone'], customerRows, 50, yPos, [28, 120, 170, 80], 16, '#2563eb');
            yPos += 18 + (Math.min(customerRows.length, 12) * 16);
        }

        if ((data.feedback || []).length) {
            if (yPos > 680) {
                doc.addPage();
                yPos = 50;
            }
            doc.fillColor(text).fontSize(16).font('Helvetica-Bold').text('Customer Feedback', 50, yPos);
            yPos += 24;
            const feedbackRows = (data.feedback || []).slice(0, 12).map((item, idx) => [
                String(idx + 1), item.customerName || 'Anonymous', item.serverName || 'Unknown', `${item.overallRating || 0}/5`, item.comment || '-'
            ]);
            drawTable(doc, ['#', 'Customer', 'Server', 'Food', 'Comment'], feedbackRows, 50, yPos, [28, 90, 90, 50, 170], 16, '#2563eb');
            yPos += 18 + (Math.min(feedbackRows.length, 12) * 16);
        }

        if ((data.servers || []).length) {
            if (yPos > 680) {
                doc.addPage();
                yPos = 50;
            }
            doc.fillColor(text).fontSize(16).font('Helvetica-Bold').text('Server Activity', 50, yPos);
            yPos += 24;
            const serverRows = (data.servers || []).slice(0, 12).map((s, idx) => [
                String(idx + 1), s.name || 'Unknown', s.status || 'active', new Date(s.createdAt).toLocaleDateString()
            ]);
            drawTable(doc, ['#', 'Server', 'Status', 'Added'], serverRows, 50, yPos, [28, 180, 80, 90], 16, '#2563eb');
        }

        doc.end();
    });
}

// Download full report PDF (authenticated)
app.get('/api/reports/download', authenticateToken, async (req, res) => {
    try {
        const data = await getReportData();
        const pdfBuffer = await generatePDFBuffer(data, 'Avera - Full Report');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=serverate-report.pdf');
        res.send(pdfBuffer);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to generate PDF' });
    }
});

// Download server report PDF (authenticated)
app.get('/api/reports/servers/pdf', authenticateToken, async (req, res) => {
    try {
        const data = await getReportData();
        const serverData = {
            totalFeedback: data.totalFeedback,
            avgRestaurant: data.avgRestaurant,
            avgServer: data.avgServer,
            positive: data.positive,
            negative: data.negative,
            totalWithRating: data.totalWithRating,
            serverRankings: data.serverRankings,
            recentFeedback: []
        };
        const pdfBuffer = await generatePDFBuffer(serverData, 'Avera - Server Performance Report');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=serverate-servers.pdf');
        res.send(pdfBuffer);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to generate PDF' });
    }
});

// Download category report PDF (authenticated)
app.get('/api/reports/categories/pdf', authenticateToken, async (req, res) => {
    try {
        const data = await getReportData();
        const categoryData = {
            totalFeedback: data.totalFeedback,
            avgRestaurant: data.avgRestaurant,
            avgServer: data.avgServer,
            positive: data.positive,
            negative: data.negative,
            totalWithRating: data.totalWithRating,
            categoryRatings: data.categoryRatings,
            recentFeedback: []
        };
        const pdfBuffer = await generatePDFBuffer(categoryData, 'Avera - Category Analysis Report');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=serverate-categories.pdf');
        res.send(pdfBuffer);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to generate PDF' });
    }
});

// =============================================
// SERVE FRONTEND - CATCH ALL ROUTE
// =============================================
// Serve the main index.html for all routes except API
app.get('/menu.html', (req, res) => { res.sendFile(path.join(__dirname, 'menu.html')); });

app.get('/admin.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'API endpoint not found' });
    }
    res.sendFile(path.join(__dirname, 'index.html'));
});

// =============================================
// ERROR HANDLING
// =============================================
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({ error: 'Something went wrong!' });
});

// =============================================
// START SERVER
// =============================================
app.listen(PORT, async () => {
    console.log(`\n🚀 Avera API running on http://localhost:${PORT}`);
    console.log(`📊 Admin Dashboard: http://localhost:${PORT}/`);
    console.log('🔐 Authentication credentials are never written to application logs.');
    console.log(process.env.NODE_ENV === 'production' ? '⏳ Waiting for persistent MongoDB connection; API writes remain blocked until ready.' : `💾 Development storage: ${isMongoConnected ? 'MongoDB' : 'local fallback'}`);
    
});