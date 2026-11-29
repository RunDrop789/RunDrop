export function sortAvailableOrdersNewestFirst(orders) {
  return [...orders].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}
