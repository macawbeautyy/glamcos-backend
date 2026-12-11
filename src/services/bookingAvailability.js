const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const SLOT_INTERVAL_MINUTES = 30;

function parseDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date
    ? null
    : parsed;
}

function parseTime(value) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  let match = input.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (match) return Number(match[1]) * 60 + Number(match[2]);

  match = input.match(/^(1[0-2]|0?[1-9]):([0-5]\d)\s*(AM|PM)$/i);
  if (!match) return null;
  const hour = Number(match[1]) % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0);
  return hour * 60 + Number(match[2]);
}

function formatTime(minutes) {
  const hour24 = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const period = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 || 12;
  return `${String(hour12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${period}`;
}

function getTodayAndTime(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
}

function getBookingDuration(booking, serviceDurations) {
  if (Array.isArray(booking.services) && booking.services.length) {
    const total = booking.services.reduce((sum, item) => {
      const duration = Number(
        item.duration || item.service?.duration || serviceDurations.get(String(item.service))
      );
      const quantity = Number(item.quantity || 1);
      return Number.isFinite(duration) && duration > 0 && Number.isInteger(quantity) && quantity > 0
        ? sum + duration * quantity
        : NaN;
    }, 0);
    return Number.isFinite(total) ? total : null;
  }
  const duration = Number(booking.service?.duration || serviceDurations.get(String(booking.service)));
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function getProviderSlots({ provider, bookings = [], date, duration, now = new Date(), serviceDurations = new Map() }) {
  const parsedDate = parseDate(date);
  if (!parsedDate || !Number.isInteger(duration) || duration <= 0) return [];
  const weekday = WEEKDAYS[parsedDate.getUTCDay()];
  const hours = provider.workingHours?.[weekday];
  if (!hours || hours.off === true) return [];

  const from = parseTime(hours.from);
  const to = parseTime(hours.to);
  if (from === null || to === null || to <= from) return [];

  const today = getTodayAndTime(now);
  if (date < today.date) return [];
  const scheduledBookings = bookings.filter((booking) =>
    !booking.provider || String(booking.provider) === String(provider._id)
  );
  const intervals = [];
  for (const booking of scheduledBookings) {
    const start = parseTime(booking.time);
    const length = getBookingDuration(booking, serviceDurations);
    if (start === null || length === null) {
      return [];
    }
    intervals.push([start, start + length]);
  }

  const slots = [];
  for (let start = from; start + duration <= to; start += SLOT_INTERVAL_MINUTES) {
    if (date === today.date && start <= today.minutes) continue;
    const end = start + duration;
    if (intervals.some(([bookedStart, bookedEnd]) => start < bookedEnd && end > bookedStart)) continue;
    slots.push(formatTime(start));
  }
  return slots;
}

module.exports = {
  WEEKDAYS,
  formatTime,
  getBookingDuration,
  getProviderSlots,
  getTodayAndTime,
  parseDate,
  parseTime,
};
