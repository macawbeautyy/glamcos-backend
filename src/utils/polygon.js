function pointOnSegment(point, start, end) {
  const cross = (point[1] - start[1]) * (end[0] - start[0]) -
    (point[0] - start[0]) * (end[1] - start[1]);
  if (Math.abs(cross) > 1e-10) return false;
  return point[0] >= Math.min(start[0], end[0]) - 1e-10 &&
    point[0] <= Math.max(start[0], end[0]) + 1e-10 &&
    point[1] >= Math.min(start[1], end[1]) - 1e-10 &&
    point[1] <= Math.max(start[1], end[1]) + 1e-10;
}

function orientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) -
    (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsIntersect(a, b, c, d) {
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);

  if (((abC > 1e-10 && abD < -1e-10) || (abC < -1e-10 && abD > 1e-10)) &&
      ((cdA > 1e-10 && cdB < -1e-10) || (cdA < -1e-10 && cdB > 1e-10))) {
    return true;
  }
  return (Math.abs(abC) <= 1e-10 && pointOnSegment(c, a, b)) ||
    (Math.abs(abD) <= 1e-10 && pointOnSegment(d, a, b)) ||
    (Math.abs(cdA) <= 1e-10 && pointOnSegment(a, c, d)) ||
    (Math.abs(cdB) <= 1e-10 && pointOnSegment(b, c, d));
}

function pointInRing(point, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j];
    const b = ring[i];
    if (pointOnSegment(point, a, b)) return true;
    const crosses = ((b[1] > point[1]) !== (a[1] > point[1])) &&
      (point[0] < ((a[0] - b[0]) * (point[1] - b[1])) / (a[1] - b[1]) + b[0]);
    if (crosses) inside = !inside;
  }
  return inside;
}

function isValidRing(ring) {
  if (!Array.isArray(ring) || ring.length < 4 ||
      !ring.every((point) => Array.isArray(point) && point.length === 2 &&
        point.every(Number.isFinite) &&
        point[0] >= -180 && point[0] <= 180 &&
        point[1] >= -90 && point[1] <= 90)) {
    return false;
  }

  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) return false;

  let twiceArea = 0;
  const edgeCount = ring.length - 1;
  for (let i = 0; i < edgeCount; i += 1) {
    const start = ring[i];
    const end = ring[i + 1];
    if (start[0] === end[0] && start[1] === end[1]) return false;
    twiceArea += start[0] * end[1] - end[0] * start[1];

    for (let j = i + 1; j < edgeCount; j += 1) {
      if (j === i + 1 || (i === 0 && j === edgeCount - 1)) continue;
      if (segmentsIntersect(start, end, ring[j], ring[j + 1])) return false;
    }
  }
  return Math.abs(twiceArea) > 1e-10;
}

function ringsIntersect(first, second) {
  for (let i = 0; i < first.length - 1; i += 1) {
    for (let j = 0; j < second.length - 1; j += 1) {
      if (segmentsIntersect(first[i], first[i + 1], second[j], second[j + 1])) return true;
    }
  }
  return false;
}

function isValidPolygon(geometry) {
  if (!geometry || geometry.type !== 'Polygon' ||
      !Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) {
    return false;
  }

  const rings = geometry.coordinates;
  if (!rings.every(isValidRing)) return false;

  const outer = rings[0];
  for (let i = 1; i < rings.length; i += 1) {
    const hole = rings[i];
    if (ringsIntersect(outer, hole) || !pointInRing(hole[0], outer) ||
        pointOnSegment(hole[0], outer[0], outer[1])) {
      return false;
    }
    for (let j = 1; j < i; j += 1) {
      if (ringsIntersect(rings[j], hole) ||
          pointInRing(hole[0], rings[j]) ||
          pointInRing(rings[j][0], hole)) {
        return false;
      }
    }
  }
  return true;
}

function pointInPolygon(point, geometry) {
  if (!Array.isArray(point) || point.length !== 2 ||
      !point.every(Number.isFinite) ||
      point[0] < -180 || point[0] > 180 ||
      point[1] < -90 || point[1] > 90 ||
      !isValidPolygon(geometry)) {
    return false;
  }

  const rings = geometry.coordinates;
  if (!pointInRing(point, rings[0])) return false;
  return !rings.slice(1).some((ring) => pointInRing(point, ring));
}

module.exports = { isValidPolygon, pointInPolygon };
