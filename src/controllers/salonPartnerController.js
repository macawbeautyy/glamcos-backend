const SalonPartner = require('../models/SalonPartner');
const https = require('https');

// ── Geocode helper — Nominatim two-step ──────────────────────────────────────
function geocode(address, city, pincode) {
  return new Promise((resolve) => {
    const q    = encodeURIComponent(`${address}, ${city}, ${pincode}, India`);
    const url  = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1`;
    const opts = { headers: { 'User-Agent': 'GlamcosApp/1.0 (glamcoslifestyle@gmail.com)' } };
    https.get(url, opts, (res) => {
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => {
        try {
          const results = JSON.parse(raw);
          if (results && results[0]) {
            resolve({ lat: parseFloat(results[0].lat), lng: parseFloat(results[0].lon) });
          } else {
            const q2   = encodeURIComponent(`${city}, India`);
            const url2 = `https://nominatim.openstreetmap.org/search?q=${q2}&format=json&limit=1`;
            https.get(url2, opts, (res2) => {
              let raw2 = '';
              res2.on('data', d => raw2 += d);
              res2.on('end', () => {
                try {
                  const r2 = JSON.parse(raw2);
                  resolve(r2[0] ? { lat: parseFloat(r2[0].lat), lng: parseFloat(r2[0].lon) } : {});
                } catch(e) { resolve({}); }
              });
            }).on('error', () => resolve({}));
          }
        } catch(e) { resolve({}); }
      });
    }).on('error', () => resolve({}));
  });
}

// POST /api/v1/salon-partners — submit application
exports.apply = async (req, res) => {
  try {
    const {
      ownerName, phone, email, salonName, yearsOld, description,
      address, city, pincode, avgMonthlySale,
      seatingCapacity, hasGst, gstNumber, services,
      enableBooking, lat, lng, images,
    } = req.body;

    const existing = await SalonPartner.findOne({ phone, status: 'pending' });
    if (existing) {
      return res.status(409).json({ message: 'An application from this phone number is already under review.' });
    }

    const partner = await SalonPartner.create({
      ownerName, phone, email, salonName, yearsOld, description,
      address, city, pincode, avgMonthlySale,
      seatingCapacity, hasGst, gstNumber, services,
      enableBooking,
      images: Array.isArray(images) ? images.slice(0, 10) : [],
      lat:    lat  || undefined,
      lng:    lng  || undefined,
      userId: req.user ? req.user._id : undefined,
    });

    res.status(201).json({ message: 'Application submitted successfully!', partner });
    require('../services/whatsappNotify').sendWhatsAppAlert(
      `🏪 New Salon Partner application\n${salonName} (${ownerName})\n📞 ${phone}${city ? `\n📍 ${city}` : ''}`
    ).catch(() => {});
  } catch (err) {
    console.error('SalonPartner apply error:', err);
    res.status(500).json({ message: 'Server error. Please try again.' });
  }
};

// GET /api/v1/salon-partners/my — check own application status
exports.myStatus = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id }).sort({ createdAt: -1 });
    res.json({ partner: partner || null });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/v1/salon-partners/my — owner updates own approved salon profile
// POST /api/v1/salon-partners/my/live-welcome-seen — the owner has seen "Your salon is live"
exports.liveWelcomeSeen = async (req, res) => {
  try {
    await SalonPartner.updateOne(
      { userId: req.user._id, status: 'approved', liveWelcomeSeenAt: { $exists: false } },
      { $set: { liveWelcomeSeenAt: new Date() } },
    );
    res.json({ message: 'OK' });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

exports.updateMyProfile = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found for this account.' });

    const allowed = [
      'salonName', 'description', 'openHours', 'address', 'city', 'pincode',
      'avgMonthlySale', 'seatingCapacity', 'hasGst', 'gstNumber', 'services',
      'enableBooking', 'lat', 'lng', 'images',
    ];
    const body = { ...req.body };
    if (body.services !== undefined) {
      if (!Array.isArray(body.services)) return res.status(400).json({ message: 'Choose what your salon offers.' });
      const seen = new Set();
      body.services = body.services
        .map((x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 40))
        .filter((x) => x.length >= 2 && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
      if (!body.services.length) return res.status(400).json({ message: 'Choose at least one thing your salon offers.' });
      if (body.services.length > 30) return res.status(400).json({ message: 'You can add up to 30.' });
    }
    if (body.lat !== undefined || body.lng !== undefined) {
      const lat = Number(body.lat); const lng = Number(body.lng);
      if (!(lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 97.5)) {
        return res.status(400).json({ message: 'Pin your salon on the map.' });
      }
      body.lat = Math.round(lat * 1e6) / 1e6; body.lng = Math.round(lng * 1e6) / 1e6;
    }
    allowed.forEach(k => { if (body[k] !== undefined) partner[k] = body[k]; });
    await partner.save();
    res.json({ message: 'Profile updated.', partner });
  } catch (err) {
    console.error('updateMyProfile error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// POST /api/v1/salon-partners/my/staff — add staff member
exports.addStaff = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found.' });

    const { name, role, bio, specialties, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ message: 'Staff name is required.' });

    partner.staff.push({ name: name.trim(), role, bio, specialties: specialties || [], color });
    await partner.save();
    res.json({ message: 'Staff member added.', staff: partner.staff });
  } catch (err) {
    console.error('addStaff error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// DELETE /api/v1/salon-partners/my/staff/:staffId — remove staff
exports.removeStaff = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found.' });

    partner.staff = partner.staff.filter(s => s._id.toString() !== req.params.staffId);
    await partner.save();
    res.json({ message: 'Staff member removed.', staff: partner.staff });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/v1/salon-partners — list all (admin)
exports.list = async (req, res) => {
  try {
    const { status } = req.query;
    const filter = status ? { status } : {};
    const rows = await SalonPartner.find(filter).sort({ createdAt: -1 }).select('+bank.accountNumber');
    const { present } = require('./salonOnboardingController');
    // Registration details (documents, bank, what is missing) for the review screen.
    const partners = await Promise.all(rows.map(async (row) => {
      const view = await present(row, { forAdmin: true });
      return { ...row.toObject(), bank: view.bank, documents: view.documents, missing: view.missing };
    }));
    res.json({ partners });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/v1/salon-partners/:id/status — approve/reject (admin)
exports.updateStatus = async (req, res) => {
  try {
    const { status, adminNote } = req.body;
    if (!['pending', 'approved', 'rejected', 'changes_requested'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status.' });
    }
    if (status === 'changes_requested' && !String(adminNote || '').trim()) {
      return res.status(400).json({ message: 'Say what the salon needs to change.' });
    }

    const updates = { status, adminNote, reviewedAt: new Date(), reviewedBy: req.user._id };

    if (status === 'approved') {
      const salon = await SalonPartner.findById(req.params.id);
      if (salon && (!salon.lat || !salon.lng)) {
        const coords = await geocode(salon.address, salon.city, salon.pincode);
        if (coords.lat) {
          updates.lat = coords.lat;
          updates.lng = coords.lng;
        }
      }
    }

    const partner = await SalonPartner.findByIdAndUpdate(req.params.id, updates, { new: true });
    if (!partner) return res.status(404).json({ message: 'Application not found.' });
    res.json({ message: `Application ${status}.`, partner });

    // Notify the applicant — only possible if they applied while logged in
    // (userId is optional on apply(), so guest/unauthenticated submissions
    // have no account to push a notification to).
    if (partner.userId) {
      const { Notif } = require('../services/notifications');
      if (status === 'approved') {
        Notif.salonPartnerApproved(partner.userId, { salonName: partner.salonName }).catch(() => {});
      } else if (status === 'rejected') {
        Notif.salonPartnerRejected(partner.userId, { salonName: partner.salonName, reason: adminNote }).catch(() => {});
      }
    }
  } catch (err) {
    console.error('updateStatus error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// DELETE /api/v1/salon-partners/:id — remove an application/partner (admin)
exports.remove = async (req, res) => {
  try {
    const partner = await SalonPartner.findByIdAndDelete(req.params.id);
    if (!partner) return res.status(404).json({ message: 'Application not found.' });
    res.json({ message: 'Salon partner deleted.', partner });
  } catch (err) {
    console.error('SalonPartner delete error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// POST /api/v1/salon-partners/my/images — upload a photo (base64)
exports.uploadImage = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found.' });

    const { image } = req.body;
    if (!image || typeof image !== 'string') return res.status(400).json({ message: 'No image provided.' });
    if (image.length > 2 * 1024 * 1024) return res.status(400).json({ message: 'Image too large (max ~1.5 MB).' });
    if ((partner.images || []).length >= 10) return res.status(400).json({ message: 'Maximum 10 images allowed.' });

    partner.images = [...(partner.images || []), image];
    await partner.save();
    res.json({ message: 'Image uploaded.', images: partner.images });
  } catch (err) {
    console.error('uploadImage error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// DELETE /api/v1/salon-partners/my/images/:index — delete a photo by index
exports.deleteImage = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found.' });

    const idx = parseInt(req.params.index, 10);
    if (isNaN(idx) || idx < 0 || idx >= (partner.images || []).length) {
      return res.status(400).json({ message: 'Invalid image index.' });
    }

    partner.images.splice(idx, 1);
    await partner.save();
    res.json({ message: 'Image deleted.', images: partner.images });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};
