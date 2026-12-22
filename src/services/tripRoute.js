/**
 * The road from the partner to the customer's door, for the live map.
 *
 * Both apps read the same route, so the customer and the partner see the same
 * road, minutes and kilometres. Google is asked once per trip and again only
 * when the partner leaves that road, never on every position. Without
 * GOOGLE_ROUTES_API_KEY this returns null and the apps show the map without a road.
 */
const axios = require('axios');
const logger = require('../utils/logger');
const { distanceMetres } = require('../utils/geo');

const GOOGLE = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const OFF_ROAD_M = 150;
const RETRY_MS = 60 * 1000;           // at least this long between two questions for one trip
const KEEP_MS = 3 * 60 * 60 * 1000;
const MAX_TRIPS = 500;
const DAILY_LIMIT = Number(process.env.ROUTES_DAILY_LIMIT) || 2000; // protects the bill

const trips = new Map(); // booking id → { route, points, askedAt, asking }
let day = '';
let askedToday = 0;

/** Google's encoded polyline → [[lat, lng]] */
function decode(text) {
  const points = [];
  let i = 0; let lat = 0; let lng = 0;
  const next = () => {
    let shift = 0; let value = 0; let byte;
    do { byte = text.charCodeAt(i++) - 63; value |= (byte & 31) << shift; shift += 5; } while (byte >= 32);
    return value & 1 ? ~(value >> 1) : value >> 1;
  };
  while (i < text.length) { lat += next(); lng += next(); points.push([lat / 1e5, lng / 1e5]); }
  return points;
}

/** Metres from a position to the nearest part of the road. */
function metresOffRoad(points, { lat, lng }) {
  const kx = Math.cos((lat * Math.PI) / 180);
  let best = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[i + 1] || a;
    const dx = (b[1] - a[1]) * kx; const dy = b[0] - a[0];
    const len = dx * dx + dy * dy;
    const t = len ? Math.min(1, Math.max(0, (((lng - a[1]) * kx) * dx + (lat - a[0]) * dy) / len)) : 0;
    best = Math.min(best, distanceMetres(lat, lng, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t));
  }
  return best;
}

async function askGoogle(from, to) {
  const at = (p) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const { data } = await axios.post(GOOGLE, {
    origin: at(from), destination: at(to), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE', regionCode: 'in',
  }, {
    timeout: 8000,
    headers: {
      'X-Goog-Api-Key': process.env.GOOGLE_ROUTES_API_KEY,
      'X-Goog-FieldMask': 'routes.polyline.encodedPolyline,routes.distanceMeters,routes.duration',
    },
  });
  const r = data?.routes?.[0];
  if (!r?.polyline?.encodedPolyline) return null;
  return { path: r.polyline.encodedPolyline, metres: Number(r.distanceMeters) || 0, seconds: parseInt(r.duration, 10) || 0 };
}

async function tripRoute(bookingId, from, to) {
  if (!process.env.GOOGLE_ROUTES_API_KEY || !from || !to) return null;
  const now = Date.now();
  const key = String(bookingId);
  const trip = trips.get(key) || { route: null, points: [], askedAt: 0, asking: null };
  if (trip.asking) return trip.asking;
  if (trip.route && metresOffRoad(trip.points, from) <= OFF_ROAD_M) return trip.route;
  if (now - trip.askedAt < RETRY_MS) return trip.route;

  const today = new Date(now).toISOString().slice(0, 10);
  if (today !== day) { day = today; askedToday = 0; }
  if (askedToday >= DAILY_LIMIT) return trip.route;
  askedToday += 1;

  for (const [k, v] of trips) if (now - v.askedAt > KEEP_MS || trips.size >= MAX_TRIPS) trips.delete(k); else break;
  trips.delete(key);
  trips.set(key, trip); // newest last
  trip.askedAt = now;
  trip.asking = (async () => {
    try {
      const route = await askGoogle(from, to);
      if (route) { trip.route = route; trip.points = decode(route.path); }
    } catch (e) {
      // Never log the request: it holds the key and a customer's position.
      logger.warn(`Road route failed: ${e.response?.status || e.code || 'error'}`);
    } finally { trip.asking = null; }
    return trip.route;
  })();
  return trip.asking;
}

module.exports = { tripRoute, decode, metresOffRoad };
