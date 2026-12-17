/**
 * Salon booking slots: built from the hours and seats the owner set in the
 * Partner app, so the customer app only offers times the salon is open and
 * stops a slot once every seat in it is taken.
 *
 * openHours is the text the Partner app writes, e.g.
 *   "Mon, Tue, Wed, Thu, Fri, Sat: 9:00 AM – 9:00 PM"  or  "Open daily: 10:00 AM – 8:00 PM"
 */
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SLOT_MINUTES = 30;
const MAX_DAYS_AHEAD = 30;
// Booking times are local to India.
const IST_OFFSET_MIN = 330;

function toMinutes(label) {
  const m = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(String(label).trim());
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === 'PM') h += 12;
  return h * 60 + Number(m[2]);
}

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

/** { days: ['Mon', ...], opens: minutes, closes: minutes } */
function parseHours(raw) {
  const out = { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], opens: 9 * 60, closes: 21 * 60 };
  if (!raw) return out;
  const text = String(raw);
  const times = text.match(/\d{1,2}:\d{2}\s*[AP]M/gi);
  if (times && times.length >= 2) {
    const a = toMinutes(times[0]);
    const b = toMinutes(times[1]);
    if (a !== null && b !== null && b > a) { out.opens = a; out.closes = b; }
  }
  const found = DAYS.filter((d) => text.includes(d));
  if (found.length) out.days = found;
  else if (/daily|everyday/i.test(text)) out.days = [...DAYS];
  else if (/closed/i.test(text)) out.days = [];
  return out;
}

/** Seats bookable at the same time: the salon's seating capacity, at least 1. */
function seatsOf(salon) {
  const n = Number(salon && salon.seatingCapacity);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : 1;
}

/** Today's date and current minute in India. */
function nowIST(now = new Date()) {
  const t = new Date(now.getTime() + IST_OFFSET_MIN * 60000);
  return { date: t.toISOString().slice(0, 10), minute: t.getUTCHours() * 60 + t.getUTCMinutes() };
}

function isValidDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

/**
 * Every start time for the date, with whether it can still be booked
 * ignoring seats (closed days give an empty list; past times are not bookable).
 */
function slotTimes(salon, date, now = new Date()) {
  if (!isValidDate(date)) return { closed: true, times: [] };
  const today = nowIST(now);
  const ahead = daysBetween(today.date, date);
  if (ahead < 0 || ahead > MAX_DAYS_AHEAD) return { closed: true, times: [] };
  const hours = parseHours(salon.openHours);
  const weekday = DAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  if (!hours.days.includes(weekday)) return { closed: true, times: [] };
  const times = [];
  for (let m = hours.opens; m + SLOT_MINUTES <= hours.closes; m += SLOT_MINUTES) {
    times.push({ time: hhmm(m), past: ahead === 0 && m <= today.minute });
  }
  return { closed: false, times };
}

module.exports = { parseHours, seatsOf, slotTimes, isValidDate, nowIST, SLOT_MINUTES, MAX_DAYS_AHEAD };
