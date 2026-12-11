const BookingReservation = require('../models/BookingReservation');

function reservationDocumentId(providerId, date) {
  return `${String(providerId)}:${date}`;
}

function reservationExpiry(date) {
  const dateStart = new Date(`${date}T00:00:00.000Z`);
  dateStart.setUTCDate(dateStart.getUTCDate() + 2);
  return dateStart;
}

async function reserveProviderTime({
  providerId,
  date,
  bookingId,
  requestFingerprint,
  startMinute,
  endMinute,
}) {
  const _id = reservationDocumentId(providerId, date);
  try {
    await BookingReservation.updateOne(
      { _id },
      {
        $setOnInsert: {
          _id,
          provider: providerId,
          date,
          expiresAt: reservationExpiry(date),
          reservations: [],
        },
      },
      { upsert: true }
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }

  const reservation = await BookingReservation.findOneAndUpdate(
    {
      _id,
      reservations: {
        $not: {
          $elemMatch: {
            startMinute: { $lt: endMinute },
            endMinute: { $gt: startMinute },
          },
        },
      },
    },
    {
      $push: {
        reservations: { bookingId, requestFingerprint, startMinute, endMinute },
      },
    },
    { new: true }
  ).lean();

  if (reservation) return { reserved: true };

  const current = await BookingReservation.findOne({ _id }).lean();
  const reservations = current?.reservations || [];
  if (reservations.some((entry) => String(entry.bookingId) === String(bookingId))) {
    return { reserved: true, existing: true };
  }
  const duplicate = requestFingerprint && reservations.find((entry) =>
    entry.requestFingerprint === requestFingerprint
  );
  return duplicate
    ? { reserved: false, duplicateBookingId: String(duplicate.bookingId) }
    : { reserved: false };
}

async function releaseProviderTime(providerId, date, bookingId) {
  return BookingReservation.updateOne(
    { _id: reservationDocumentId(providerId, date) },
    { $pull: { reservations: { bookingId } } }
  );
}

module.exports = {
  releaseProviderTime,
  reserveProviderTime,
};
