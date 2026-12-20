export interface SmsInboundAction {
  isOptOut: boolean;
  isResubscribe: boolean;
  keyword?: string;
}

export function checkInboundSmsAction(text: string): SmsInboundAction {
  const cleaned = String(text || '')
    .toUpperCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return { isOptOut: false, isResubscribe: false };
  }

  const optOutSet = new Set([
    'STOP',
    'STOPALL',
    'UNSUBSCRIBE',
    'CANCEL',
    'QUIT',
    'END',
    'REMOVE ME',
    'PLEASE REMOVE',
    'DELETE MY NUMBER',
    'TAKE ME OFF',
    'DO NOT TEXT',
    'DO NOT CONTACT',
    'STOP TEXTING',
    'GO AWAY',
    'NO THANKS AND STOP',
  ]);

  const resubscribeSet = new Set(['START', 'UNSTOP', 'YES']);

  // Check opt-out keywords (exact match or phrase boundary)
  for (const kw of optOutSet) {
    if (
      cleaned === kw ||
      cleaned.startsWith(kw + ' ') ||
      cleaned.endsWith(' ' + kw) ||
      cleaned.includes(` ${kw} `)
    ) {
      return { isOptOut: true, isResubscribe: false, keyword: kw };
    }
  }

  // Check resubscribe keywords
  for (const kw of resubscribeSet) {
    if (
      cleaned === kw ||
      cleaned.startsWith(kw + ' ') ||
      cleaned.endsWith(' ' + kw) ||
      cleaned.includes(` ${kw} `)
    ) {
      return { isOptOut: false, isResubscribe: true, keyword: kw };
    }
  }

  return { isOptOut: false, isResubscribe: false };
}
