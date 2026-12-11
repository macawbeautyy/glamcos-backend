function distanceMetres(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isMissingGeoIndexError(error) {
  return error?.code === 291 ||
    error?.codeName === 'NoQueryExecutionPlans' ||
    /unable to find index for \$geoNear query/i.test(error?.message || '');
}

module.exports = { distanceMetres, isMissingGeoIndexError };
