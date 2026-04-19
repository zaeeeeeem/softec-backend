type Period = 'today' | 'yesterday' | 'this_week' | 'this_month' | 'last_7_days' | 'last_30_days' | 'this_year';

function todayInTz(tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
}

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + days);
  return [
    dt.getFullYear(),
    String(dt.getMonth() + 1).padStart(2, '0'),
    String(dt.getDate()).padStart(2, '0'),
  ].join('-');
}

export function resolveDateRange(period: string, tz: string): { dateFrom: string; dateTo: string } {
  const today = todayInTz(tz);
  const p = (period as Period) ?? 'this_month';

  switch (p) {
    case 'today':
      return { dateFrom: today, dateTo: today };
    case 'yesterday': {
      const y = addDays(today, -1);
      return { dateFrom: y, dateTo: y };
    }
    case 'this_week': {
      const [yr, mo, da] = today.split('-').map(Number);
      const dt = new Date(yr, mo - 1, da);
      const dow = dt.getDay(); // 0=Sun, 1=Mon
      const daysToMonday = dow === 0 ? -6 : 1 - dow;
      return { dateFrom: addDays(today, daysToMonday), dateTo: today };
    }
    case 'this_month':
      return { dateFrom: today.slice(0, 8) + '01', dateTo: today };
    case 'last_7_days':
      return { dateFrom: addDays(today, -7), dateTo: today };
    case 'last_30_days':
      return { dateFrom: addDays(today, -30), dateTo: today };
    case 'this_year':
      return { dateFrom: today.slice(0, 4) + '-01-01', dateTo: today };
    default:
      return { dateFrom: today.slice(0, 8) + '01', dateTo: today };
  }
}

export function resolveAsOfDate(period: string | undefined, tz: string): string {
  return todayInTz(tz);
}
