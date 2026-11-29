import { eligibleVehicleTypes } from './tiers.js';
import { haversineKm } from './geo.js';

export function eligibleLineRecipients(drivers, activeOrders, followedLineUserIds, maxActiveOrders) {
  const activeCountByDriver = new Map();
  for (const activeOrder of activeOrders) {
    activeCountByDriver.set(
      activeOrder.driver_id,
      (activeCountByDriver.get(activeOrder.driver_id) || 0) + 1
    );
  }
  const followedIds = new Set(followedLineUserIds);

  return [...new Set(
    drivers
      .filter(driver =>
        (activeCountByDriver.get(driver.id) || 0) < maxActiveOrders &&
        followedIds.has(driver.line_user_id)
      )
      .map(driver => driver.line_user_id)
  )];
}

function validPoint(lat, lng) {
  if (lat == null || lng == null) return null;
  const point = { lat: Number(lat), lng: Number(lng) };
  if (!Number.isFinite(point.lat) || point.lat < -90 || point.lat > 90 ||
      !Number.isFinite(point.lng) || point.lng < -180 || point.lng > 180) {
    return null;
  }
  return point;
}

export function rankLineRecipients(recipients, order) {
  const vehicleRank = new Map(
    eligibleVehicleTypes(order.vehicleType).map((vehicleType, index) => [vehicleType, index])
  );
  const pickup = validPoint(order.pickupLat, order.pickupLng);

  return [...recipients].sort((a, b) => {
    const typeOrder = (vehicleRank.get(a.vehicleType) ?? Number.MAX_SAFE_INTEGER) -
      (vehicleRank.get(b.vehicleType) ?? Number.MAX_SAFE_INTEGER);
    if (typeOrder !== 0) return typeOrder;

    const aLocation = validPoint(a.lastLat, a.lastLng);
    const bLocation = validPoint(b.lastLat, b.lastLng);
    const aDistance = pickup && aLocation ? haversineKm(pickup, aLocation) : Infinity;
    const bDistance = pickup && bLocation ? haversineKm(pickup, bLocation) : Infinity;
    if (aDistance !== bDistance) return aDistance - bDistance;
    return String(a.driverId).localeCompare(String(b.driverId));
  });
}
