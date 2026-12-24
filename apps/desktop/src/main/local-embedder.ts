/*
 * Zero-config 2-tier local semantic embedder for Memory v2 & episodic recall.
 *
 * Tier A: Loopback Ollama (`nomic-embed-text` / `mxbai-embed-large` / `bge-m3`
 *   or any installed Ollama embedding model) when running locally.
 * Tier B: Pure TypeScript 256-dim dense semantic embedder (0ms cold start,
 *   zero native/ML dependencies, 100% offline/in-process even for confidential
 *   and restricted turns). Combines Porter-style stemming, curated semantic
 *   concept-cluster expansion, stemmed bigrams, and character 3/4-gram hashed
 *   subword projections into an L2-normalized Float32 vector.
 */

export const LOCAL_SEMANTIC_EMBEDDING_DIM = 256;
export const LOCAL_SEMANTIC_MODEL_ID = "teyrin-local-semantic-v1" as const;

export type SemanticEmbedderBackend = "local-semantic" | "ollama";

export interface SemanticEmbedderStatus {
  readonly backend: SemanticEmbedderBackend;
  readonly dimensions: number;
  readonly modelId: string;
}

export interface OllamaEmbeddingBridge {
  readonly discover: () => Promise<readonly { readonly name: string }[]>;
  readonly embed: (
    model: string,
    texts: readonly string[],
    signal?: AbortSignal,
  ) => Promise<readonly Float32Array[]>;
  readonly selectEmbeddingModels: (
    models: readonly { readonly name: string }[],
  ) => readonly { readonly name: string }[];
}

export interface LocalSemanticEmbedderOptions {
  readonly discoveryTtlMs?: number;
  readonly now?: () => number;
  readonly ollama?: OllamaEmbeddingBridge;
  readonly timeoutMs?: number;
}

const PREFERRED_OLLAMA_MODELS = [
  "nomic-embed-text",
  "mxbai-embed-large",
  "bge-m3",
] as const;

const DEFAULT_DISCOVERY_TTL_MS = 600_000;
const DEFAULT_OLLAMA_TIMEOUT_MS = 3_000;

const STOP_WORDS = new Set(
  (
    "a an and are as at be been being but by can could did do does doing for from had has have having he her hers him his how i if in into is it its " +
    "me my of on or our ours she should so that the their theirs them then there these they this those to too was we were what when where which " +
    "who whom why will with would you your yours about any just like also than very shall may might must not no yes " +
    "please thanks thank ok okay hi hello hey well really quite some such here"
  ).split(" "),
);

interface ConceptCluster {
  readonly id: string;
  /** Primary dedicated dimensions in [0, 63] for zero-collision concept alignment. */
  readonly primarySlot: number;
  readonly secondarySlot: number;
  readonly terms: readonly string[];
}

/**
 * Curated everyday personal-assistant concept clusters. Each cluster is mapped
 * to dedicated low-collision dimensions AND hashed projections so paraphrased
 * queries with zero lexical overlap (e.g. "allergic to peanuts" <-> "what snacks
 * can I eat?", "I live in Leeds" <-> "I moved to York") score high cosine
 * similarity deterministically in 0ms with zero external dependencies.
 */
const CONCEPT_CLUSTERS: readonly ConceptCluster[] = [
  {
    id: "food_diet_allergy",
    primarySlot: 0,
    secondarySlot: 1,
    terms: [
      "food",
      "eat",
      "eaten",
      "eating",
      "ate",
      "snack",
      "snacks",
      "meal",
      "meals",
      "breakfast",
      "lunch",
      "dinner",
      "supper",
      "brunch",
      "diet",
      "dietary",
      "vegan",
      "vegetarian",
      "pescatarian",
      "keto",
      "halal",
      "kosher",
      "gluten",
      "celiac",
      "coeliac",
      "dairy",
      "lactose",
      "nut",
      "nuts",
      "peanut",
      "peanuts",
      "almond",
      "almonds",
      "cashew",
      "walnut",
      "hazelnut",
      "pistachio",
      "tree",
      "shellfish",
      "seafood",
      "shrimp",
      "prawn",
      "allergy",
      "allergies",
      "allergic",
      "intolerant",
      "intolerance",
      "anaphylaxis",
      "epipen",
      "recipe",
      "recipes",
      "cook",
      "cooking",
      "bake",
      "baking",
      "kitchen",
      "restaurant",
      "cafe",
      "coffee",
      "tea",
      "drink",
      "drinks",
      "beverage",
      "cuisine",
      "spicy",
      "sweet",
      "sugar",
      "fruit",
      "vegetable",
      "meat",
      "chicken",
      "poultry",
      "beef",
      "pork",
      "fish",
      "bread",
      "cheese",
      "milk",
      "egg",
      "eggs",
      "soy",
      "sesame",
      "hungry",
      "menu",
      "takeout",
      "takeaway",
      "grocery",
      "groceries",
      "catering",
      "dessert",
      "chocolate",
      "pasta",
      "pizza",
      "salad",
      "soup",
      "sandwich",
      "taste",
      "flavour",
      "flavor",
    ],
  },
  {
    id: "allergy_diet_constraint",
    primarySlot: 2,
    secondarySlot: 3,
    terms: [
      "allergy",
      "allergies",
      "allergic",
      "intolerant",
      "intolerance",
      "peanut",
      "peanuts",
      "nut",
      "nuts",
      "gluten",
      "lactose",
      "dairy",
      "shellfish",
      "vegan",
      "vegetarian",
      "diet",
      "dietary",
      "avoid",
      "cannot",
      "cant",
      "snack",
      "snacks",
      "eat",
      "eating",
      "food",
      "meal",
      "restaurant",
      "safe",
      "ingredient",
      "ingredients",
    ],
  },
  {
    id: "home_location_relocation",
    primarySlot: 4,
    secondarySlot: 5,
    terms: [
      "home",
      "house",
      "flat",
      "apartment",
      "live",
      "living",
      "lived",
      "lives",
      "move",
      "moved",
      "moving",
      "relocate",
      "relocated",
      "relocating",
      "relocation",
      "city",
      "town",
      "village",
      "county",
      "region",
      "area",
      "district",
      "suburb",
      "neighbourhood",
      "neighborhood",
      "local",
      "locally",
      "nearby",
      "near",
      "based",
      "address",
      "country",
      "location",
      "where",
      "hometown",
      "reside",
      "resident",
      "settle",
      "settled",
      "commute",
      "postcode",
      "timezone",
      "time",
      "zone",
      "uk",
      "britain",
      "england",
      "scotland",
      "wales",
      "yorkshire",
      "leeds",
      "york",
      "london",
      "manchester",
      "sheffield",
      "edinburgh",
      "bristol",
      "birmingham",
      "oxford",
      "cambridge",
      "liverpool",
      "newcastle",
      "glasgow",
      "cardiff",
      "belfast",
      "nottingham",
      "brighton",
      "bath",
      "huddersfield",
      "halifax",
      "bradford",
      "harrogate",
      "usa",
      "canada",
      "europe",
      "australia",
    ],
  },
  {
    id: "work_role_career",
    primarySlot: 6,
    secondarySlot: 7,
    terms: [
      "work",
      "working",
      "worked",
      "job",
      "role",
      "career",
      "title",
      "position",
      "profession",
      "occupation",
      "engineer",
      "developer",
      "architect",
      "manager",
      "director",
      "founder",
      "ceo",
      "cto",
      "cfo",
      "designer",
      "analyst",
      "consultant",
      "lead",
      "principal",
      "staff",
      "company",
      "organisation",
      "organization",
      "employer",
      "firm",
      "startup",
      "agency",
      "team",
      "colleague",
      "coworker",
      "boss",
      "client",
      "clients",
      "customer",
      "customers",
      "project",
      "projects",
      "sprint",
      "milestone",
      "deadline",
      "deadlines",
      "deliverable",
      "deliverables",
      "quarterly",
      "roadmap",
      "okr",
      "kpi",
      "office",
      "remote",
      "hybrid",
      "contract",
      "contracts",
      "nec",
      "freelance",
      "business",
      "industry",
      "construction",
      "manage",
      "managing",
      "responsible",
      "department",
      "stakeholder",
    ],
  },
  {
    id: "finance_budget_money",
    primarySlot: 8,
    secondarySlot: 9,
    terms: [
      "finance",
      "financial",
      "budget",
      "budgets",
      "spend",
      "spending",
      "spent",
      "expense",
      "expenses",
      "cost",
      "costs",
      "price",
      "pricing",
      "money",
      "cash",
      "pound",
      "pounds",
      "gbp",
      "dollar",
      "dollars",
      "usd",
      "euro",
      "euros",
      "eur",
      "salary",
      "income",
      "revenue",
      "profit",
      "margin",
      "invoice",
      "invoices",
      "billing",
      "bill",
      "bills",
      "tax",
      "vat",
      "pension",
      "savings",
      "invest",
      "investment",
      "bank",
      "banking",
      "mortgage",
      "rent",
      "loan",
      "debt",
      "credit",
      "ledger",
      "accounting",
      "accountant",
      "forecast",
      "quote",
      "payment",
      "subscription",
      "fee",
      "fees",
      "limit",
      "ceiling",
      "cap",
      "funding",
      "payroll",
    ],
  },
  {
    id: "health_medical_fitness",
    primarySlot: 10,
    secondarySlot: 11,
    terms: [
      "health",
      "healthy",
      "medical",
      "medicine",
      "doctor",
      "gp",
      "clinic",
      "hospital",
      "dentist",
      "dental",
      "tooth",
      "teeth",
      "molar",
      "prescription",
      "symptom",
      "pain",
      "sleep",
      "insomnia",
      "exercise",
      "workout",
      "gym",
      "run",
      "running",
      "marathon",
      "jog",
      "yoga",
      "swim",
      "swimming",
      "cycle",
      "cycling",
      "bike",
      "walk",
      "walking",
      "hike",
      "hiking",
      "fitness",
      "weight",
      "nutrition",
      "vitamin",
      "therapy",
      "mental",
      "stress",
      "injury",
      "physio",
      "blood",
      "heart",
      "vision",
      "glasses",
      "checkup",
      "appointment",
    ],
  },
  {
    id: "coding_tech_software",
    primarySlot: 12,
    secondarySlot: 13,
    terms: [
      "code",
      "coding",
      "program",
      "programming",
      "software",
      "typescript",
      "javascript",
      "python",
      "rust",
      "golang",
      "java",
      "csharp",
      "cpp",
      "sql",
      "postgres",
      "postgresql",
      "sqlite",
      "mysql",
      "redis",
      "mongo",
      "react",
      "vue",
      "svelte",
      "nextjs",
      "node",
      "nodejs",
      "electron",
      "vite",
      "docker",
      "kubernetes",
      "git",
      "github",
      "gitlab",
      "branch",
      "commit",
      "pull",
      "deploy",
      "deployment",
      "rollout",
      "release",
      "freeze",
      "pipeline",
      "test",
      "testing",
      "vitest",
      "jest",
      "playwright",
      "lint",
      "eslint",
      "api",
      "rest",
      "graphql",
      "backend",
      "frontend",
      "database",
      "schema",
      "bug",
      "debug",
      "refactor",
      "compiler",
      "framework",
      "library",
      "package",
      "cli",
      "terminal",
      "wsl",
      "linux",
      "windows",
      "macos",
      "shader",
      "vulkan",
      "gpu",
      "monorepo",
      "pnpm",
      "npm",
      "stack",
      "tech",
      "tool",
      "tools",
    ],
  },
  {
    id: "communication_style_writing",
    primarySlot: 14,
    secondarySlot: 15,
    terms: [
      "write",
      "writing",
      "written",
      "reply",
      "replies",
      "respond",
      "response",
      "tone",
      "style",
      "voice",
      "format",
      "formatting",
      "concise",
      "brief",
      "short",
      "detailed",
      "thorough",
      "verbose",
      "bullet",
      "bullets",
      "list",
      "table",
      "heading",
      "headings",
      "markdown",
      "plain",
      "english",
      "british",
      "uk",
      "american",
      "us",
      "spelling",
      "grammar",
      "formal",
      "informal",
      "casual",
      "friendly",
      "direct",
      "email",
      "emails",
      "mail",
      "message",
      "messages",
      "slack",
      "teams",
      "draft",
      "summary",
      "summaries",
      "summarize",
      "summarise",
      "report",
      "reports",
      "memo",
      "letter",
      "document",
      "docx",
      "pdf",
      "presentation",
      "slides",
      "pptx",
      "spreadsheet",
      "excel",
      "xlsx",
      "date",
      "dates",
      "metric",
      "imperial",
      "units",
      "language",
      "prose",
      "jargon",
    ],
  },
  {
    id: "calendar_schedule_time",
    primarySlot: 16,
    secondarySlot: 17,
    terms: [
      "calendar",
      "schedule",
      "scheduled",
      "scheduling",
      "meeting",
      "meetings",
      "appointment",
      "call",
      "calls",
      "zoom",
      "standup",
      "sync",
      "event",
      "invite",
      "availability",
      "free",
      "busy",
      "morning",
      "afternoon",
      "evening",
      "weekday",
      "weekend",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
      "today",
      "tomorrow",
      "weekly",
      "daily",
      "monthly",
      "annual",
      "deadline",
      "reminder",
      "alarm",
      "timezone",
      "utc",
      "gmt",
      "bst",
      "est",
      "pst",
      "hour",
      "hours",
      "time",
      "slot",
      "cadence",
      "frequency",
    ],
  },
  {
    id: "travel_transport",
    primarySlot: 18,
    secondarySlot: 19,
    terms: [
      "travel",
      "travelling",
      "traveling",
      "trip",
      "trips",
      "flight",
      "flights",
      "fly",
      "flying",
      "airline",
      "airport",
      "plane",
      "aviation",
      "seat",
      "seats",
      "window",
      "aisle",
      "hotel",
      "hotels",
      "booking",
      "itinerary",
      "passport",
      "visa",
      "luggage",
      "baggage",
      "train",
      "rail",
      "station",
      "drive",
      "driving",
      "car",
      "vehicle",
      "electric",
      "petrol",
      "parking",
      "holiday",
      "vacation",
      "abroad",
      "destination",
      "route",
      "ticket",
      "tickets",
      "haul",
      "long-haul",
    ],
  },
  {
    id: "family_pets_personal",
    primarySlot: 20,
    secondarySlot: 21,
    terms: [
      "family",
      "wife",
      "husband",
      "partner",
      "spouse",
      "married",
      "kid",
      "kids",
      "child",
      "children",
      "son",
      "daughter",
      "baby",
      "parent",
      "parents",
      "mother",
      "mum",
      "mom",
      "father",
      "dad",
      "brother",
      "sister",
      "sibling",
      "friend",
      "friends",
      "pet",
      "pets",
      "dog",
      "puppy",
      "canine",
      "cat",
      "kitten",
      "feline",
      "companion",
      "vet",
      "breed",
      "birthday",
      "anniversary",
      "wedding",
      "gift",
      "age",
      "old",
      "years",
      "name",
      "called",
      "pronoun",
      "pronouns",
      "identity",
      "personal",
      "myself",
    ],
  },
  {
    id: "hobbies_leisure_media",
    primarySlot: 22,
    secondarySlot: 23,
    terms: [
      "hobby",
      "hobbies",
      "interest",
      "interests",
      "enjoy",
      "enjoying",
      "favourite",
      "favorite",
      "sport",
      "sports",
      "football",
      "soccer",
      "rugby",
      "cricket",
      "tennis",
      "golf",
      "climb",
      "climbing",
      "music",
      "guitar",
      "piano",
      "song",
      "album",
      "concert",
      "book",
      "books",
      "read",
      "reading",
      "novel",
      "author",
      "film",
      "movie",
      "movies",
      "cinema",
      "series",
      "podcast",
      "game",
      "gaming",
      "boardgame",
      "chess",
      "photo",
      "photography",
      "garden",
      "gardening",
      "art",
      "draw",
      "drawing",
      "paint",
      "craft",
      "diy",
      "woodwork",
      "cycling",
      "hiking",
    ],
  },
  {
    id: "security_privacy_policy",
    primarySlot: 24,
    secondarySlot: 25,
    terms: [
      "security",
      "secure",
      "privacy",
      "private",
      "confidential",
      "restricted",
      "public",
      "internal",
      "permission",
      "permissions",
      "approval",
      "approve",
      "auth",
      "oauth",
      "token",
      "key",
      "encrypt",
      "encryption",
      "audit",
      "compliance",
      "gdpr",
      "policy",
      "rule",
      "rules",
      "boundary",
      "sandbox",
      "backup",
      "vault",
    ],
  },
  {
    id: "decisions_goals_planning",
    primarySlot: 26,
    secondarySlot: 27,
    terms: [
      "decide",
      "decided",
      "decision",
      "decisions",
      "choose",
      "chose",
      "chosen",
      "select",
      "selected",
      "goal",
      "goals",
      "objective",
      "plan",
      "planning",
      "strategy",
      "priority",
      "priorities",
      "prefer",
      "preference",
      "preferences",
      "always",
      "never",
      "avoid",
      "requirement",
      "requirements",
      "constraint",
      "constraints",
      "standard",
      "default",
      "convention",
      "workflow",
      "process",
      "procedure",
      "checklist",
      "open",
      "unresolved",
      "commitment",
      "todo",
      "task",
      "achieve",
      "milestone",
      "launch",
      "venue",
      "shortlist",
    ],
  },
];

// Precomputed stem -> clusters lookup table built once at module load (<0.2ms).
const CLUSTER_BY_STEM = buildClusterIndex();

function buildClusterIndex(): ReadonlyMap<string, readonly ConceptCluster[]> {
  const map = new Map<string, ConceptCluster[]>();
  for (const cluster of CONCEPT_CLUSTERS) {
    for (const term of cluster.terms) {
      const variants = new Set([
        term.toLowerCase(),
        porterStem(term.toLowerCase()),
      ]);
      for (const variant of variants) {
        if (!variant) continue;
        const list = map.get(variant) ?? [];
        if (!list.includes(cluster)) list.push(cluster);
        map.set(variant, list);
      }
    }
  }
  return map;
}

/**
 * Lightweight deterministic English Porter-style stemmer. Zero dependencies,
 * handles common inflectional and derivational suffixes cleanly.
 */
export function porterStem(raw: string): string {
  let word = raw.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (word.length <= 3) return word;

  // Step 1a: Plurals
  if (word.endsWith("sses")) {
    word = word.slice(0, -2);
  } else if (word.endsWith("ies") && word.length > 4) {
    word = `${word.slice(0, -3)}y`;
  } else if (
    word.endsWith("s") &&
    !word.endsWith("ss") &&
    !word.endsWith("us") &&
    !word.endsWith("is")
  ) {
    word = word.slice(0, -1);
  }

  // Step 1b: -ed / -ing
  if (word.endsWith("eed") && word.length > 4) {
    word = word.slice(0, -1);
  } else if (
    word.endsWith("ing") &&
    word.length > 5 &&
    /[aeiou]/u.test(word.slice(0, -3))
  ) {
    word = word.slice(0, -3);
    word = repairStemEnding(word);
  } else if (
    word.endsWith("ed") &&
    word.length > 4 &&
    /[aeiou]/u.test(word.slice(0, -2))
  ) {
    word = word.slice(0, -2);
    word = repairStemEnding(word);
  }

  // Step 2: Derivational suffixes
  const suffixMap: readonly (readonly [string, string])[] = [
    ["ational", "ate"],
    ["tional", "tion"],
    ["isation", "ise"],
    ["ization", "ize"],
    ["iveness", "ive"],
    ["fulness", "ful"],
    ["ousness", "ous"],
    ["encies", "ence"],
    ["ancies", "ance"],
    ["ations", "ate"],
    ["ation", "ate"],
    ["ator", "ate"],
    ["alism", "al"],
    ["ness", ""],
    ["ment", ""],
    ["able", ""],
    ["ible", ""],
    ["ance", ""],
    ["ence", ""],
    ["ical", "ic"],
    ["ally", "al"],
    ["ful", ""],
    ["less", ""],
    ["ing", ""],
    ["ity", ""],
    ["ive", ""],
    ["ize", ""],
    ["ise", ""],
    ["ous", ""],
    ["ic", ""],
    ["ly", ""],
    ["er", ""],
    ["est", ""],
  ];

  for (const [suffix, replacement] of suffixMap) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      word = `${word.slice(0, -suffix.length)}${replacement}`;
      break;
    }
  }

  if (word.endsWith("y") && word.length > 4 && /[^aeiou]y$/u.test(word)) {
    word = `${word.slice(0, -1)}i`;
  }
  if (word.endsWith("e") && word.length > 4 && !word.endsWith("ee")) {
    word = word.slice(0, -1);
  }
  return word;
}

function repairStemEnding(stem: string): string {
  if (stem.endsWith("at") || stem.endsWith("bl") || stem.endsWith("iz")) {
    return `${stem}e`;
  }
  if (
    stem.length >= 4 &&
    stem[stem.length - 1] === stem[stem.length - 2] &&
    !/[lsz]$/u.test(stem)
  ) {
    return stem.slice(0, -1);
  }
  return stem;
}

/**
 * Pure TypeScript 256-dim dense semantic vector embedder (Tier B).
 * Deterministic, 0ms cold start, zero dependencies, 100% offline/private.
 */
export function embedLocalDeterministic(text: string): Float32Array {
  const vector = new Float32Array(LOCAL_SEMANTIC_EMBEDDING_DIM);
  const rawTokens = tokenizeForEmbedding(text);
  if (rawTokens.length === 0) return vector;

  const stems = rawTokens.map((token) => porterStem(token));
  const clusterHits = new Map<ConceptCluster, number>();

  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i]!;
    const stem = stems[i]!;

    // 1. Exact + stemmed unigram projections into hashed space [64, 255].
    projectHashedFeature(vector, `w:${raw}`, 1.15);
    if (stem.length >= 2) {
      projectHashedFeature(vector, `s:${stem}`, 1.75);
    }

    // 2. Character 3-gram and 4-gram subword projections (robust to morphology & typos).
    const padded = `^${raw}$`;
    for (let n = 3; n <= 4; n += 1) {
      if (padded.length < n) continue;
      for (let pos = 0; pos <= padded.length - n; pos += 1) {
        projectHashedFeature(
          vector,
          `g${n}:${padded.slice(pos, pos + n)}`,
          0.35,
        );
      }
    }

    // 3. Stemmed bigram context.
    if (i > 0) {
      projectHashedFeature(vector, `b:${stems[i - 1]}_${stem}`, 1.1);
    }

    // 4. Concept-cluster expansion.
    const matched = CLUSTER_BY_STEM.get(raw) ?? CLUSTER_BY_STEM.get(stem) ?? [];
    for (const cluster of matched) {
      clusterHits.set(cluster, (clusterHits.get(cluster) ?? 0) + 1);
    }
  }

  // Apply concept-cluster activations into dedicated slots [0, 63] AND hashed space.
  for (const [cluster, hitCount] of clusterHits.entries()) {
    const strength = 2.6 * (1 + Math.log1p(hitCount));
    vector[cluster.primarySlot] = (vector[cluster.primarySlot] ?? 0) + strength;
    vector[cluster.secondarySlot] =
      (vector[cluster.secondarySlot] ?? 0) + strength * 0.7;
    projectHashedFeature(vector, `c:${cluster.id}`, strength * 0.65);
  }

  return l2Normalize(vector);
}

/** Batch helper for Tier B deterministic local embeddings. */
export function embedLocalDeterministicBatch(
  texts: readonly string[],
): readonly Float32Array[] {
  return texts.map((text) => embedLocalDeterministic(text));
}

/**
 * 2-tier Zero-Config Local Semantic Embedder:
 * - Tier A: Loopback Ollama embedding model when installed & reachable.
 * - Tier B: Always-available pure-TS 256-dim local semantic embedder.
 *
 * Confidential/restricted text can force Tier B (`inProcessOnly: true`) so it
 * never even crosses a loopback HTTP socket.
 */
export class LocalSemanticEmbedder {
  readonly #discoveryTtlMs: number;
  readonly #now: () => number;
  readonly #ollama?: OllamaEmbeddingBridge;
  readonly #timeoutMs: number;
  #cachedOllama:
    | {
        readonly checkedAt: number;
        readonly model?: string;
      }
    | undefined;
  #lastStatus: SemanticEmbedderStatus = {
    backend: "local-semantic",
    dimensions: LOCAL_SEMANTIC_EMBEDDING_DIM,
    modelId: LOCAL_SEMANTIC_MODEL_ID,
  };

  public constructor(options: LocalSemanticEmbedderOptions = {}) {
    this.#discoveryTtlMs = options.discoveryTtlMs ?? DEFAULT_DISCOVERY_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    if (options.ollama) this.#ollama = options.ollama;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
  }

  /** Returns the currently active backend & model without blocking on I/O. */
  public status(): SemanticEmbedderStatus {
    return this.#lastStatus;
  }

  /** Resolves the active backend (checking Ollama at most once per TTL). */
  public async resolveStatus(options?: {
    readonly inProcessOnly?: boolean;
  }): Promise<SemanticEmbedderStatus> {
    if (options?.inProcessOnly || !this.#ollama) {
      return {
        backend: "local-semantic",
        dimensions: LOCAL_SEMANTIC_EMBEDDING_DIM,
        modelId: LOCAL_SEMANTIC_MODEL_ID,
      };
    }
    const model = await this.#discoverOllamaModel();
    if (model) {
      if (
        this.#lastStatus.backend !== "ollama" ||
        this.#lastStatus.modelId !== model
      ) {
        this.#lastStatus = {
          backend: "ollama",
          dimensions:
            this.#lastStatus.backend === "ollama"
              ? this.#lastStatus.dimensions
              : 768,
          modelId: model,
        };
      }
      return this.#lastStatus;
    }
    this.#lastStatus = {
      backend: "local-semantic",
      dimensions: LOCAL_SEMANTIC_EMBEDDING_DIM,
      modelId: LOCAL_SEMANTIC_MODEL_ID,
    };
    return this.#lastStatus;
  }

  /** Embeds a batch of texts using Tier A (Ollama) if available, else Tier B. */
  public async embedBatch(
    texts: readonly string[],
    options?: {
      readonly inProcessOnly?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly backend: SemanticEmbedderBackend;
    readonly modelId: string;
    readonly vectors: readonly Float32Array[];
  }> {
    if (texts.length === 0) {
      const current = await this.resolveStatus(options);
      return {
        backend: current.backend,
        modelId: current.modelId,
        vectors: [],
      };
    }

    if (!options?.inProcessOnly && this.#ollama) {
      const model = await this.#discoverOllamaModel();
      if (model) {
        try {
          const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
          const signal = options?.signal
            ? AbortSignal.any([options.signal, timeoutSignal])
            : timeoutSignal;
          const vectors = await this.#ollama.embed(model, texts, signal);
          if (
            vectors.length === texts.length &&
            vectors.every((vector) => vector.length > 0)
          ) {
            this.#lastStatus = {
              backend: "ollama",
              dimensions: vectors[0]!.length,
              modelId: model,
            };
            return {
              backend: "ollama",
              modelId: model,
              vectors,
            };
          }
        } catch {
          // Ollama unavailable or timed out: degrade seamlessly to Tier B.
          this.#cachedOllama = { checkedAt: this.#now() };
        }
      }
    }

    const vectors = embedLocalDeterministicBatch(texts);
    if (!options?.inProcessOnly) {
      this.#lastStatus = {
        backend: "local-semantic",
        dimensions: LOCAL_SEMANTIC_EMBEDDING_DIM,
        modelId: LOCAL_SEMANTIC_MODEL_ID,
      };
    }
    return {
      backend: "local-semantic",
      modelId: LOCAL_SEMANTIC_MODEL_ID,
      vectors,
    };
  }

  /** Embeds a single text string into a dense normalized vector. */
  public async embedOne(
    text: string,
    options?: {
      readonly inProcessOnly?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly backend: SemanticEmbedderBackend;
    readonly modelId: string;
    readonly vector: Float32Array;
  }> {
    const result = await this.embedBatch([text], options);
    return {
      backend: result.backend,
      modelId: result.modelId,
      vector:
        result.vectors[0] ?? new Float32Array(LOCAL_SEMANTIC_EMBEDDING_DIM),
    };
  }

  async #discoverOllamaModel(): Promise<string | undefined> {
    if (!this.#ollama) return undefined;
    const now = this.#now();
    if (
      this.#cachedOllama &&
      now - this.#cachedOllama.checkedAt < this.#discoveryTtlMs
    ) {
      return this.#cachedOllama.model;
    }
    let selected: string | undefined;
    try {
      const discovered = await this.#ollama.discover();
      const candidates = this.#ollama.selectEmbeddingModels(discovered);
      for (const preferred of PREFERRED_OLLAMA_MODELS) {
        const match = candidates.find(
          (candidate) =>
            candidate.name === preferred ||
            candidate.name.startsWith(`${preferred}:`),
        );
        if (match) {
          selected = match.name;
          break;
        }
      }
      if (!selected) selected = candidates[0]?.name;
    } catch {
      selected = undefined;
    }
    this.#cachedOllama = {
      checkedAt: now,
      ...(selected ? { model: selected } : {}),
    };
    return selected;
  }
}

function tokenizeForEmbedding(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? [])
    .map((token) => token.replace(/^['_-]+|['_-]+$/gu, ""))
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

const HASH_SPACE_START = 64;
const HASH_SPACE_SIZE = LOCAL_SEMANTIC_EMBEDDING_DIM - HASH_SPACE_START;

function projectHashedFeature(
  vector: Float32Array,
  feature: string,
  weight: number,
): void {
  const h1 = fnv1a32(feature, 0x811c9dc5);
  const h2 = fnv1a32(feature, 0x01000193 ^ 0x9e3779b9);
  const idx1 = HASH_SPACE_START + (h1 % HASH_SPACE_SIZE);
  const sign1 = (h1 & 0x80000000) === 0 ? 1 : -1;
  const idx2 = HASH_SPACE_START + (h2 % HASH_SPACE_SIZE);
  const sign2 = (h2 & 0x80000000) === 0 ? 1 : -1;
  vector[idx1] = (vector[idx1] ?? 0) + sign1 * weight;
  vector[idx2] = (vector[idx2] ?? 0) + sign2 * weight * 0.5;
}

function fnv1a32(value: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function l2Normalize(vector: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]!;
    normSq += v * v;
  }
  if (normSq === 0) return vector;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vector.length; i += 1) {
    vector[i] = vector[i]! * inv;
  }
  return vector;
}
