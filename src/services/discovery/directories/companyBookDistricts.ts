import { findOblastByLocation } from '../oblasts';
import { normalizeLocationName } from '../locationMatch';

/** EKATTE district codes keyed by oblasts.ts id. */
export const OBLAST_TO_DISTRICT: Record<string, string> = {
  'софия': 'SOF',
  'софия област': 'SFO',
  'благоевград': 'BLG',
  'бургас': 'BGS',
  'варна': 'VAR',
  'велико търново': 'VTR',
  'видин': 'VID',
  'враца': 'VRC',
  'габрово': 'GAB',
  'добрич': 'DOB',
  'кърджали': 'KRZ',
  'кюстендил': 'KNL',
  'ловеч': 'LOV',
  'монтана': 'MON',
  'пазарджик': 'PAZ',
  'перник': 'PER',
  'плевен': 'PVN',
  'пловдив': 'PDV',
  'разград': 'RAZ',
  'русе': 'RSE',
  'силистра': 'SLS',
  'сливен': 'SLV',
  'смолян': 'SML',
  'стара загора': 'SZR',
  'търговище': 'TGV',
  'хасково': 'HKV',
  'шумен': 'SHU',
  'ямбол': 'JAM',
};

export function districtForLocation(location: string): string | undefined {
  const oblast = findOblastByLocation(location);
  if (oblast) return OBLAST_TO_DISTRICT[oblast.id];
  const key = normalizeLocationName(location);
  return OBLAST_TO_DISTRICT[key];
}
