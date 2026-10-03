const express = require('express');
const router  = express.Router();
const fs      = require('fs');
const path    = require('path');

const settingsPath    = path.join(__dirname, '../data/settings.json');
const logoPath        = path.join(__dirname, '../public/assets/logo.png');
const logoDefaultPath = path.join(__dirname, '../public/assets/logo-default.png');
const leavesPath      = path.join(__dirname, '../data/leaves.json');
const wfhPath         = path.join(__dirname, '../data/wfh.json');

const readSettings  = () => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const writeSettings = d  => fs.writeFileSync(settingsPath, JSON.stringify(d, null, 2));

const requireAuth = (req, res, next) => {
  if (req.session && req.session.user) return next();
  res.status(401).json({ success: false, message: 'Unauthorized' });
};

// GET /api/customize/settings
router.get('/settings', (req, res) => {
  res.json({ success: true, settings: readSettings() });
});

// PUT /api/customize/settings — update colors & app name
router.put('/settings', requireAuth, (req, res) => {
  const settings = readSettings();
  if (req.body.primary)   settings.colors.primary   = req.body.primary;
  if (req.body.secondary) settings.colors.secondary = req.body.secondary;
  if (req.body.appName)   settings.appName           = req.body.appName;
  writeSettings(settings);
  res.json({ success: true, settings });
});

// POST /api/customize/logo — base64 image upload
router.post('/logo', requireAuth, (req, res) => {
  const { data } = req.body;
  if (!data) return res.status(400).json({ success: false, message: 'No image data provided' });

  // Back up the default logo before first overwrite
  if (!fs.existsSync(logoDefaultPath) && fs.existsSync(logoPath)) {
    fs.copyFileSync(logoPath, logoDefaultPath);
  }

  const base64 = data.replace(/^data:image\/\w+;base64,/, '');
  const buffer = Buffer.from(base64, 'base64');
  fs.writeFileSync(logoPath, buffer);

  res.json({ success: true, logoPath: '/assets/logo.png?t=' + Date.now() });
});

// POST /api/customize/reset — restore defaults
router.post('/reset', requireAuth, (req, res) => {
  const defaults = {
    colors: { primary: '#198D87', secondary: '#2C3E50' },
    appName:  'Unified Workspace',
    logoPath: '/assets/logo.png'
  };
  writeSettings(defaults);

  // Restore the default logo file if a backup exists
  if (fs.existsSync(logoDefaultPath)) {
    fs.copyFileSync(logoDefaultPath, logoPath);
  }

  res.json({ success: true, settings: defaults });
});

// POST /api/customize/reset-balances — reset demo counters (annual leave taken, WFH days used)
// WITHOUT deleting any requests or tasks. Flags all existing leave/WFH records so they no
// longer count against balances; new requests created after this still count normally.
router.post('/reset-balances', requireAuth, (req, res) => {
  const flagFile = (file) => {
    if (!fs.existsSync(file)) return 0;
    const records = JSON.parse(fs.readFileSync(file, 'utf8'));
    records.forEach(r => { r.excludeFromBalance = true; });
    fs.writeFileSync(file, JSON.stringify(records, null, 2));
    return records.length;
  };

  const leaves = flagFile(leavesPath);
  const wfh    = flagFile(wfhPath);

  res.json({
    success: true,
    message: 'Leave and WFH balances reset to full. All requests and tasks were kept.',
    counts: { leaves, wfh }
  });
});

module.exports = router;
