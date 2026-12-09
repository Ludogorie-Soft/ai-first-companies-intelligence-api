/**
 * Canonical list of Bulgaria's 28 oblasts for persona search.
 *
 * `location` is the string discovery / locationMatch already understand
 * (e.g. "област Ловеч", "София-град", "Софийска област").
 * `id` is the stable key used in API payloads and nationwide job fan-out.
 */

export const NATIONWIDE_LOCATION = 'all' as const;

export interface OblastOption {
  /** Stable id — also the gazetteer key in locationMatch.OBLAST_SEATS. */
  id: string;
  /** Bulgarian UI label. */
  labelBg: string;
  /** English UI label. */
  labelEn: string;
  /** Location string passed to discovery. */
  location: string;
}

export const BULGARIAN_OBLASTS: readonly OblastOption[] = [
  { id: 'благоевград',    labelBg: 'Благоевград',         labelEn: 'Blagoevgrad',          location: 'област Благоевград' },
  { id: 'бургас',         labelBg: 'Бургас',              labelEn: 'Burgas',               location: 'област Бургас' },
  { id: 'варна',          labelBg: 'Варна',               labelEn: 'Varna',                location: 'област Варна' },
  { id: 'велико търново', labelBg: 'Велико Търново',      labelEn: 'Veliko Tarnovo',       location: 'област Велико Търново' },
  { id: 'видин',          labelBg: 'Видин',               labelEn: 'Vidin',                location: 'област Видин' },
  { id: 'враца',          labelBg: 'Враца',               labelEn: 'Vratsa',               location: 'област Враца' },
  { id: 'габрово',        labelBg: 'Габрово',             labelEn: 'Gabrovo',              location: 'област Габрово' },
  { id: 'добрич',         labelBg: 'Добрич',              labelEn: 'Dobrich',              location: 'област Добрич' },
  { id: 'кърджали',       labelBg: 'Кърджали',            labelEn: 'Kardzhali',            location: 'област Кърджали' },
  { id: 'кюстендил',      labelBg: 'Кюстендил',           labelEn: 'Kyustendil',           location: 'област Кюстендил' },
  { id: 'ловеч',          labelBg: 'Ловеч',               labelEn: 'Lovech',               location: 'област Ловеч' },
  { id: 'монтана',        labelBg: 'Монтана',             labelEn: 'Montana',              location: 'област Монтана' },
  { id: 'пазарджик',      labelBg: 'Пазарджик',           labelEn: 'Pazardzhik',           location: 'област Пазарджик' },
  { id: 'перник',         labelBg: 'Перник',              labelEn: 'Pernik',               location: 'област Перник' },
  { id: 'плевен',         labelBg: 'Плевен',              labelEn: 'Pleven',               location: 'област Плевен' },
  { id: 'пловдив',        labelBg: 'Пловдив',             labelEn: 'Plovdiv',              location: 'област Пловдив' },
  { id: 'разград',        labelBg: 'Разград',             labelEn: 'Razgrad',              location: 'област Разград' },
  { id: 'русе',           labelBg: 'Русе',                labelEn: 'Ruse',                 location: 'област Русе' },
  { id: 'силистра',       labelBg: 'Силистра',            labelEn: 'Silistra',             location: 'област Силистра' },
  { id: 'сливен',         labelBg: 'Сливен',              labelEn: 'Sliven',               location: 'област Сливен' },
  { id: 'смолян',         labelBg: 'Смолян',              labelEn: 'Smolyan',              location: 'област Смолян' },
  { id: 'софия',          labelBg: 'София (столица)',     labelEn: 'Sofia (capital)',      location: 'София-град' },
  { id: 'софия област',   labelBg: 'София (област)',      labelEn: 'Sofia (province)',     location: 'Софийска област' },
  { id: 'стара загора',   labelBg: 'Стара Загора',        labelEn: 'Stara Zagora',         location: 'област Стара Загора' },
  { id: 'търговище',      labelBg: 'Търговище',           labelEn: 'Targovishte',          location: 'област Търговище' },
  { id: 'хасково',        labelBg: 'Хасково',             labelEn: 'Haskovo',              location: 'област Хасково' },
  { id: 'шумен',          labelBg: 'Шумен',               labelEn: 'Shumen',               location: 'област Шумен' },
  { id: 'ямбол',          labelBg: 'Ямбол',               labelEn: 'Yambol',               location: 'област Ямбол' },
] as const;

export const ALLOWED_MAX_RESULTS = [50, 100, 200, 300, 500] as const;
export type AllowedMaxResults = (typeof ALLOWED_MAX_RESULTS)[number];

const LOCATION_SET = new Set(BULGARIAN_OBLASTS.map((o) => o.location));
const LOCATION_BY_ID = new Map(BULGARIAN_OBLASTS.map((o) => [o.id, o]));

export function isNationwideLocation(location: string): boolean {
  return location.trim().toLowerCase() === NATIONWIDE_LOCATION;
}

export function isValidOblastLocation(location: string): boolean {
  return LOCATION_SET.has(location.trim());
}

export function findOblastByLocation(location: string): OblastOption | undefined {
  const trimmed = location.trim();
  return BULGARIAN_OBLASTS.find((o) => o.location === trimmed);
}

export function findOblastById(id: string): OblastOption | undefined {
  return LOCATION_BY_ID.get(id);
}

export function parseAllowedMaxResults(raw: unknown): AllowedMaxResults | null {
  const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return null;
  return (ALLOWED_MAX_RESULTS as readonly number[]).includes(n)
    ? (n as AllowedMaxResults)
    : null;
}

export function nationwideDisplayName(): string {
  return 'Цяла България';
}
