const FALLBACK_TIMEZONES = [
  'UTC',
  'Europe/London',
  'Europe/Dublin',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Madrid',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

let cachedTimezones: string[] | null = null;

export function getSupportedTimezones(): string[] {
  if (!cachedTimezones) {
    try {
      const intlWithSupported = Intl as typeof Intl & {
        supportedValuesOf?: (key: string) => string[];
      };
      if (typeof intlWithSupported.supportedValuesOf === 'function') {
        const list = intlWithSupported.supportedValuesOf('timeZone');
        cachedTimezones = list.includes('UTC') ? list : ['UTC', ...list];
      } else {
        cachedTimezones = FALLBACK_TIMEZONES;
      }
    } catch {
      cachedTimezones = FALLBACK_TIMEZONES;
    }
  }
  return cachedTimezones;
}

export function formatCurrencyAmount(amount: string, currency: string): string {
  const num = Number(amount);
  if (Number.isNaN(num)) {
    return `${currency} ${amount}`;
  }
  try {
    return new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(num);
  } catch {
    return `${currency} ${amount}`;
  }
}
