import { isSafePublicPlacePhraseV1 } from "./place-images.js";

export interface TownSubjectV1 {
  /** Which Wikipedia knows the names the answer will use. */
  readonly language: string;
  /** "Massachusetts" in "Cambridge, Massachusetts". */
  readonly region?: string;
  readonly town: string;
}

const ENGLISH_LEAD_IN =
  /\b(?:things?\s+to\s+(?:do|see|visit)\s+(?:in|around|near)|(?:what(?:'s|\s+is)|is)\s+there\s+(?:anything\s+)?to\s+(?:do|see)\s+(?:in|around|near)|places?\s+to\s+(?:visit|go|eat|see|stay)\s+(?:in|around|near)|(?:trip|vacation|holiday|getaway|city\s+break|short\s+break|break|itinerary|guide)\s+(?:to|in|for|around)|(?:weekend|day\s+out|days?|nights?)\s+in)\s+(\p{L}[\p{L}' .-]{2,48})(?:,\s*(\p{L}[\p{L} .-]{1,30}))?/iu;
const ENGLISH_END =
  /\s+(?:with|for|on|over|this|next|tomorrow|today|tonight|when|if|and|or|but|in|at|during|from|by\s+(?:car|train|bus|plane)|without|that|please|as|around|before|after|under|near|where|to|including|then)\b.*$/iu;

const NAME = String.raw`(\p{L}[\p{L}'’ .-]{1,48})`;
const latin = (source: string) =>
  new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${source.replaceAll("NAME", NAME)})`,
    "iu",
  );
/** Words that end a town's name, or show that it is not a town at all. */
const latinEnd = (words: string) =>
  new RegExp(String.raw`\s+(?:${words})(?![\p{L}\p{N}]).*$`, "iu");

/**
 * The same question in other languages. Each pattern is wording that is always
 * about visiting a place, as in English above.
 */
const OTHER_LANGUAGES: readonly {
  readonly end?: RegExp;
  readonly language: string;
  readonly patterns: readonly RegExp[];
}[] = [
  {
    end: latinEnd(
      "con|para|por|en|este|esta|el|durante|desde|sin|y|o|de|del|si|cuando|mañana|hoy|que",
    ),
    language: "es",
    patterns: [
      latin(
        String.raw`(?:qu[eé]|cosas\s+(?:que|para)|lugares\s+(?:que|para|por))\s+(?:puedo\s+|se\s+puede\s+)?(?:hacer|ver|visitar)(?:\s+(?:y|o)\s+(?:hacer|ver|visitar))?\s+en\s+NAME`,
      ),
      latin(
        String.raw`(?:viaje|escapada|itinerario|gu[ií]a|vacaciones|fin\s+de\s+semana|d[ií]as?|noches?)\s+(?:a|en|por|de\s+viaje\s+en)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd(
      "avec|pour|en|ce|cet|cette|le|la|les|pendant|depuis|sans|et|ou|de|du|si|quand|demain|aujourd'hui|dans",
    ),
    language: "fr",
    patterns: [
      latin(
        String.raw`(?:que|quoi|choses\s+à|lieux\s+à|endroits\s+à)\s+(?:peut-on\s+)?(?:faire|voir|visiter)(?:\s+(?:et|ou)\s+(?:faire|voir|visiter))?\s+(?:à|a|en|au|aux|dans)\s+NAME`,
      ),
      latin(
        String.raw`(?:week-?end|séjour|voyage|vacances|itinéraire|jours?|nuits?)\s+(?:à|en|au|aux)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd(
      "machen|unternehmen|sehen|besichtigen|anschauen|erleben|besuchen|zu|mit|für|am|im|in|an|diese[snmr]?|nächste[snmr]?|morgen|heute|und|oder|ohne|wenn|bei|von|planen",
    ),
    language: "de",
    patterns: [
      latin(
        String.raw`was\s+(?:kann|könnte|sollte|muss)\s+(?:man|ich|wir)\s+in\s+NAME`,
      ),
      latin(
        String.raw`(?:sehenswürdigkeiten|ausflugsziele|aktivitäten|was\s+gibt\s+es)\s+(?:in|rund\s+um)\s+NAME`,
      ),
      latin(
        String.raw`(?:reise|ausflug|städtereise|städtetrip|trip|urlaub|kurztrip)\s+(?:nach|in)\s+NAME`,
      ),
      latin(String.raw`(?:wochenende|tagen?|nächte)\s+in\s+NAME`),
    ],
  },
  {
    end: latinEnd(
      "con|per|in|questo|questa|il|la|durante|da|senza|e|o|di|se|quando|domani|oggi|che",
    ),
    language: "it",
    patterns: [
      latin(
        String.raw`(?:cosa|cose\s+da|posti\s+da|luoghi\s+da)\s+(?:posso\s+|si\s+può\s+)?(?:fare|vedere|visitare)(?:\s+(?:e|o)\s+(?:fare|vedere|visitare))?\s+(?:a|ad|in)\s+NAME`,
      ),
      latin(
        String.raw`(?:viaggio|vacanza|weekend|fine\s+settimana|itinerario|giorni|notti)\s+(?:a|ad|in)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd(
      "com|para|por|em|este|esta|neste|nesta|o|a|durante|desde|sem|e|ou|de|do|da|se|quando|amanhã|hoje|que",
    ),
    language: "pt",
    patterns: [
      latin(
        String.raw`(?:o\s+que|coisas\s+para|lugares\s+para)\s+(?:posso\s+)?(?:fazer|ver|visitar|conhecer)(?:\s+(?:e|ou)\s+(?:fazer|ver|visitar))?\s+(?:em|no|na)\s+NAME`,
      ),
      latin(
        String.raw`(?:viagem|roteiro|férias|fim\s+de\s+semana|dias|noites)\s+(?:a|para|em|no|na)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd(
      "met|voor|op|in|dit|deze|volgend|morgen|vandaag|en|of|zonder|als|van|te",
    ),
    language: "nl",
    patterns: [
      latin(
        String.raw`(?:wat\s+(?:is\s+er\s+|kun\s+je\s+|kan\s+ik\s+)?(?:te\s+)?(?:doen|zien)|bezienswaardigheden|dingen\s+om\s+te\s+doen)\s+in\s+NAME`,
      ),
      latin(
        String.raw`(?:reis|stedentrip|weekend|weekendje|dagen|dagje|vakantie)\s+(?:naar|in)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd(
      "z|ze|na|dla|w|we|i|lub|albo|bez|jeśli|kiedy|jutro|dzisiaj|dziś",
    ),
    language: "pl",
    patterns: [
      latin(
        String.raw`(?:co|miejsca)\s+(?:warto\s+)?(?:robić|zrobić|zobaczyć|zwiedzić|zwiedzać)\s+we?\s+NAME`,
      ),
      latin(String.raw`(?:atrakcje|weekend|dni)\s+we?\s+NAME`),
    ],
  },
  {
    end: latinEnd("med|för|i|på|och|eller|den|denna|nästa|imorgon|idag|utan"),
    language: "sv",
    patterns: [
      latin(
        String.raw`(?:vad\s+(?:kan\s+man|finns\s+det\s+att|ska\s+man)\s+(?:göra|se)|saker\s+att\s+(?:göra|se)|sevärdheter|resa|helg|dagar)\s+(?:i|till)\s+NAME`,
      ),
    ],
  },
  {
    language: "tr",
    patterns: [
      /(\p{Lu}[\p{L} ]{1,30}?)['’](?:da|de|ta|te)\s+(?:gezilecek|ne\s+yapılır|neler\s+yapılır|görülecek|yapılacak)/u,
    ],
  },
  {
    end: latinEnd("dengan|untuk|pada|di|yang|dan|atau|besok|hari|tanpa"),
    language: "id",
    patterns: [
      latin(
        String.raw`(?:tempat\s+wisata|wisata|liburan|objek\s+wisata)\s+(?:di|ke)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd("với|cho|trong|vào|và|hoặc|ngày|không|có"),
    language: "vi",
    patterns: [
      latin(
        String.raw`(?:địa\s+điểm\s+du\s+lịch|du\s+lịch|đi\s+chơi|chơi\s+gì)\s+(?:ở|tại)\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd("с|со|на|для|в|во|и|или|без|если|когда|завтра|сегодня|за"),
    language: "ru",
    patterns: [
      latin(
        String.raw`(?:что\s+(?:можно\s+)?(?:посмотреть|делать|посетить|сделать)|куда\s+(?:сходить|пойти)|достопримечательности|выходные)\s+во?\s+NAME`,
      ),
    ],
  },
  {
    end: latinEnd("з|зі|на|для|в|у|і|та|або|без|якщо|коли|завтра|сьогодні"),
    language: "uk",
    patterns: [
      latin(
        String.raw`(?:що\s+(?:можна\s+)?(?:подивитися|робити|відвідати)|куди\s+(?:сходити|піти)|вихідні)\s+[ву]\s+NAME`,
      ),
    ],
  },
  {
    language: "ja",
    patterns: [
      /(?:^|[、。\s「])([\p{Script=Han}\p{Script=Katakana}ー]{2,12}?)(?:の|で|に|へ|を)?(?:おすすめの?)?(?:観光|見どころ|名所|旅行|(?:\d|[０-９一二三四五])+泊)/u,
      /(?:^|[、。\s「])([\p{Script=Han}\p{Script=Katakana}ー]{2,12}?)で(?:何(?:を|が|か)?(?:する|でき|しよう|見)|できること|やること|行くべき)/u,
    ],
  },
  {
    language: "zh",
    patterns: [
      /(?:^|[，。\s去在])([\p{Script=Han}]{2,8}?)(?:有(?:什么|什麼|哪些|啥)(?:好玩|值得|景点|景點|可以玩)|(?:旅游|旅遊|旅行)?(?:景点|景點|攻略)|(?:旅游|旅遊)|(?:\d|[一二三四五六七])+(?:日|天)游|(?:怎么|怎麼)?玩(?:什么|什麼|儿))/u,
    ],
  },
  {
    language: "ko",
    patterns: [
      /(?:^|\s)(\p{Script=Hangul}{2,8}?)(?:에서|에|의)?\s*(?:가\s?볼\s?만한|볼거리|관광지?|여행|할\s?만한|할\s?(?:일|것|거리)|(?:\d)+박)/u,
    ],
  },
  {
    language: "hi",
    patterns: [
      /(?:^|\s)([\p{Script=Devanagari} ]{2,30}?)\s+में\s+(?:घूमने|देखने|करने|क्या\s+(?:देखें|करें))/u,
    ],
  },
  {
    end: latinEnd("مع|في|خلال|من|و|أو|غدا|اليوم"),
    language: "ar",
    patterns: [
      /(?:ماذا\s+(?:أفعل|نفعل|يمكنني\s+أن\s+أفعل)|أماكن\s+سياحية|الأماكن\s+السياحية|معالم\s+سياحية|السياحة|رحلة\s+إلى)\s+(?:في\s+)?([\p{Script=Arabic} ]{2,30})/u,
    ],
  },
];

/** "My mum's", "the garden", "January": wording that is not a town. */
const NOT_A_TOWN =
  /^(?:a|an|the|my|our|your|his|her|their|this|that|here|there|town|bed|summer|winter|spring|autumn|fall|january|february|march|april|may|june|july|august|september|october|november|december|advance|total|general|person|work|school|casa|mi|mis|tu|su|la|el|los|las|una?|uno|total|familia|familie|chez|ma|mon|mes|ta|ton|sa|son|notre|votre|leur|un|une|le|les|der|die|das|dem|den|mein\p{L}*|dein\p{L}*|unser\p{L}*|sein\p{L}*|ihr\p{L}*|zuhause|ferien|il|lo|gli|mia|mio|miei|sua|suo|nostr\p{L}*|minha|meu|nossa|nosso|sua|seu|o|os|as|mijn|het|de|een|ons|onze|moj\p{L}*|min|mitt|mina|моей|моём|моем|моего|доме|дома|家|自宅|会社|学校|今年|来年|週末|我|我们|我們|你|他|她|우리|집|학교|घर|मेरे|بيت|بيتي|منزل|منزلي)(?![\p{L}\p{N}])/iu;
const PERSON_IN_EASTERN_NAME = /(?:さん|ちゃん|くん|先生|家$|씨$)/u;
const SMALL_WORDS = new Set([
  "by",
  "da",
  "de",
  "del",
  "di",
  "do",
  "en",
  "in",
  "la",
  "le",
  "next",
  "of",
  "on",
  "the",
  "under",
  "upon",
  "sur",
  "am",
]);

/** Parts of large English-speaking countries where town names repeat. */
const REGIONS = new Map<string, string>();
for (const entry of (
  "AL:Alabama|AK:Alaska|AZ:Arizona|AR:Arkansas|CA:California|CO:Colorado|CT:Connecticut|DE:Delaware|DC:Washington, D.C.|FL:Florida|GA:Georgia|HI:Hawaii|ID:Idaho|IL:Illinois|IN:Indiana|IA:Iowa|KS:Kansas|KY:Kentucky|LA:Louisiana|ME:Maine|MD:Maryland|MA:Massachusetts|MI:Michigan|MN:Minnesota|MS:Mississippi|MO:Missouri|MT:Montana|NE:Nebraska|NV:Nevada|NH:New Hampshire|NJ:New Jersey|NM:New Mexico|NY:New York|NC:North Carolina|ND:North Dakota|OH:Ohio|OK:Oklahoma|OR:Oregon|PA:Pennsylvania|RI:Rhode Island|SC:South Carolina|SD:South Dakota|TN:Tennessee|TX:Texas|UT:Utah|VT:Vermont|VA:Virginia|WA:Washington|WV:West Virginia|WI:Wisconsin|WY:Wyoming" +
  "|BC:British Columbia|AB:Alberta|SK:Saskatchewan|MB:Manitoba|ON:Ontario|QC:Quebec|NB:New Brunswick|NS:Nova Scotia|PEI:Prince Edward Island|NL:Newfoundland and Labrador" +
  "|NSW:New South Wales|QLD:Queensland|VIC:Victoria|TAS:Tasmania|SA:South Australia" +
  "|UK:England|USA:United States|US:United States|UAE:United Arab Emirates|:Scotland|:Wales|:England|:Northern Ireland|:Western Australia|:Northern Territory|:Washington, D.C."
).split("|")) {
  const [code = "", name = ""] = entry.split(":");
  if (code) REGIONS.set(code.toLowerCase(), name);
  REGIONS.set(name.toLowerCase(), name);
}

let countries: ReadonlySet<string> | undefined;

function knownRegion(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const text = raw
    .replace(ENGLISH_END, "")
    .replace(/[.]/gu, "")
    .trim()
    .toLowerCase();
  const region = REGIONS.get(text);
  if (region) return region;
  if (!countries) {
    const names = new Intl.DisplayNames("en", {
      fallback: "none",
      type: "region",
    });
    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
    countries = new Set(
      letters.flatMap((a) =>
        letters.flatMap((b) => {
          const name = names.of(`${a}${b}`);
          return name ? [name.toLowerCase()] : [];
        }),
      ),
    );
  }
  return countries.has(text)
    ? text.replace(/(^|\s)\p{L}/gu, (letter) => letter.toUpperCase())
    : undefined;
}

function tidyTown(raw: string): string | undefined {
  const town = raw.replace(/[\s.'-]+$/gu, "").trim();
  if (
    town.length < 2 ||
    town.split(" ").length > 4 ||
    /'s?(?![\p{L}])/u.test(town) ||
    /\.\s/u.test(town.replace(/^st\.\s/iu, "")) ||
    NOT_A_TOWN.test(town) ||
    PERSON_IN_EASTERN_NAME.test(town)
  ) {
    return undefined;
  }
  return town
    .split(" ")
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (index > 0 && SMALL_WORDS.has(lower)) return lower;
      // Typed in capitals or small letters: write it as a name.
      return word === lower || word === word.toUpperCase()
        ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        : word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

/**
 * The town someone wants to visit, in any of the languages above. Only wording
 * that is always about a place counts, so a person's name is never looked up.
 */
export function extractTownSubjectV1(
  prompt: string,
): TownSubjectV1 | undefined {
  const text = prompt.replace(/[’]/gu, "'").replace(/\s+/gu, " ").trim();
  if (text.length > 320) return undefined;
  const english = ENGLISH_LEAD_IN.exec(text);
  if (english?.[1]) {
    const town = tidyTown(english[1].replace(ENGLISH_END, ""));
    if (!town || town.length < 3 || !isSafePublicPlacePhraseV1(town)) {
      return undefined;
    }
    const region =
      english[1].replace(ENGLISH_END, "") === english[1]
        ? knownRegion(english[2])
        : undefined;
    return { language: "en", ...(region ? { region } : {}), town };
  }
  for (const { end, language, patterns } of OTHER_LANGUAGES) {
    for (const pattern of patterns) {
      const captured = pattern.exec(text)?.[1];
      if (!captured) continue;
      const town = tidyTown(end ? captured.replace(end, "") : captured);
      if (town && (town.length > 40 || !isSafeOrNotLatin(town))) {
        return undefined;
      }
      if (town) return { language, town };
    }
  }
  return undefined;
}

function isSafeOrNotLatin(town: string): boolean {
  return !/^[\p{Script=Latin}\s'.-]+$/u.test(town) || town.length < 3
    ? true
    : isSafePublicPlacePhraseV1(town);
}
