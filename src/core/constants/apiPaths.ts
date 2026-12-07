/** Backend API mount paths — used by routes/index.ts and cookie path construction. */
export const API_PREFIX = '/api';

export const API_MOUNTS = {
  auth: '/auth',
  users: '/users',
  adminNotes: '/admin-notes',
  adminTags: '/admin-tags',
  vendors: '/vendors',
  admin: '/admin',
  categories: '/categories',
  products: '/products',
  cart: '/cart',
  checkout: '/checkout',
  orders: '/orders',
  suborders: '/suborders',
  webhooks: '/webhooks',
  coupons: '/coupons',
  commissions: '/commissions',
  payouts: '/payouts',
  shipping: '/shipping',
  returns: '/returns',
  tax: '/tax',
  reviews: '/reviews',
  wishlist: '/wishlist',
  search: '/search',
  notifications: '/notifications',
  inventory: '/inventory',
  newsletter: '/newsletter',
  contact: '/contact',
  webVitals: '/web-vitals',
  audit: '/audit',
  settings: '/settings',
  homepage: '/homepage',
  reports: '/reports',
  wallet: '/wallet',
  adminWallet: '/admin/wallet',
  uploads: '/uploads',
  supportTickets: '/support-tickets',
  bugReports: '/bug-reports',
  productQna: '/product-qna',
  giftCards: '/gift-cards',
  cashbackOffers: '/cashback-offers',
  payments: '/payments',
  exports: '/exports',
  shortLinks: '/short-links',
} as const;

export const HEALTH_PATH = '/health';
export const HEALTH_LIVE_PATH = '/health/live';

export const AUTH_COOKIE_PATH = `${API_PREFIX}${API_MOUNTS.auth}`;
export const WEBHOOKS_RAW_PATH = `${API_PREFIX}${API_MOUNTS.webhooks}`;
export const SHIPPING_WEBHOOKS_RAW_PATH = `${API_PREFIX}${API_MOUNTS.shipping}/webhooks`;
