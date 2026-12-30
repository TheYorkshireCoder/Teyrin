import { createHash } from "node:crypto";

export interface ExplicitUserMemory {
  readonly category: "fact" | "open_item" | "preference";
  readonly expiresAt?: string;
  readonly naturalLanguage: string;
  readonly object: string;
  readonly predicate: string;
  readonly scopeHint?: "user_private" | "workspace_private";
}

/**
 * Infers a canonical predicate/category/object from free-form memory text
 * (used by manual `memory.remember`, `memory_save`, and Markdown import so
 * statements like "I moved to York" share the exact canonical predicate
 * `user.profile.region` as "I live in Leeds" and supersede automatically).
 */
export function inferCanonicalMemorySlot(text: string): {
  readonly category: "fact" | "open_item" | "preference";
  readonly object: string;
  readonly predicate: string;
} {
  const extracted = extractExplicitUserMemory(text);
  if (extracted) {
    return {
      category: extracted.category,
      object: extracted.object,
      predicate: extracted.predicate,
    };
  }
  const trimmed = text.trim();
  const normalized = normalise(trimmed);

  // Second-person saved statements (e.g. "You live in Leeds.", "You moved to York.")
  const secondPersonRegion = normalized
    .match(
      /^you\s+(?:live in|are based in|moved to|relocated to|are from)\s+(.{2,80})$/iu,
    )?.[1]
    ?.trim();
  if (secondPersonRegion && looksLikeBroadLocation(secondPersonRegion)) {
    return {
      category: "fact",
      object: secondPersonRegion,
      predicate: "user.profile.region",
    };
  }
  const secondPersonName = normalized
    .match(/^your name is\s+([\p{L}][\p{L}'’ -]{0,79})$/iu)?.[1]
    ?.trim();
  if (secondPersonName) {
    return {
      category: "fact",
      object: secondPersonName,
      predicate: "user.identity.name",
    };
  }
  const secondPersonRole = normalized
    .match(/^(?:your role is|you work as)\s+(.{2,120})$/iu)?.[1]
    ?.trim();
  if (secondPersonRole) {
    return {
      category: "fact",
      object: secondPersonRole,
      predicate: "user.profile.role",
    };
  }
  const secondPersonOrg = normalized
    .match(/^you work (?:at|for)\s+(.{2,120})$/iu)?.[1]
    ?.trim();
  if (secondPersonOrg) {
    return {
      category: "fact",
      object: secondPersonOrg,
      predicate: "user.profile.organisation",
    };
  }
  const secondPersonAllergy = normalized
    .match(
      /^you (?:are allergic to|have an? allergy to|are intolerant to)\s+(.{2,100})$/iu,
    )?.[1]
    ?.trim();
  if (secondPersonAllergy) {
    return {
      category: "fact",
      object: secondPersonAllergy,
      predicate: canonicalSlugPredicate(
        "user.diet.allergy",
        secondPersonAllergy,
      ),
    };
  }
  const secondPersonLanguage = normalized
    .match(
      /^you prefer\s+((?:uk|us|british|american) english(?: spelling)?|english|[a-z]+ language)$/iu,
    )?.[1]
    ?.trim();
  if (secondPersonLanguage) {
    return {
      category: "preference",
      object: secondPersonLanguage,
      predicate: "user.preference.language",
    };
  }
  const secondPersonStay = normalized
    .match(
      /^you are (?:currently )?staying\s+(?:in|near|at)\s+(.{2,80})$/iu,
    )?.[1]
    ?.trim();
  if (secondPersonStay) {
    return {
      category: "fact",
      object: secondPersonStay,
      predicate: "user.profile.current_stay",
    };
  }
  if (
    /^(?:my|your)\s+(?:daughters?|sons?|children|kids?)\s+(?:are|is)\b/iu.test(
      normalized,
    ) &&
    /\b(?:dog|puppy|cat|pet)\s+(?:is|are)\b/iu.test(normalized)
  ) {
    return {
      category: "fact",
      object: trimmed,
      predicate: "user.family.household",
    };
  }
  const childPredicate = inferFamilyChildPredicate(normalized);
  if (childPredicate) {
    return {
      category: "fact",
      object: trimmed,
      predicate: childPredicate,
    };
  }
  const petSpeciesMatch = normalized.match(
    /^(?:(?:my|your)\s+(dog|puppy|cat|rabbit|hamster|bird|horse|pet)\s+(?:is|are)\b|(?:i|you)\s+have\s+a\s+(dog|puppy|cat|rabbit|hamster|bird|horse|pet)\b)/iu,
  );
  if (petSpeciesMatch) {
    const rawSpecies = (
      petSpeciesMatch[1] ??
      petSpeciesMatch[2] ??
      "pet"
    ).toLowerCase();
    const species = rawSpecies === "puppy" ? "dog" : rawSpecies;
    return {
      category: "fact",
      object: trimmed,
      predicate: `user.family.pet.${species}`,
    };
  }
  if (
    /^(?:(?:my|your)\s+(?:wife|husband|spouse|partner)\s+(?:is|are)\b|(?:i\s+am|you\s+are)\s+married\s+to\b)/iu.test(
      normalized,
    )
  ) {
    return {
      category: "fact",
      object: trimmed,
      predicate: "user.family.partner",
    };
  }

  return {
    category: "fact",
    object: trimmed,
    predicate: `founder.memory.${createHash("sha256")
      .update(trimmed.toLowerCase(), "utf8")
      .digest("hex")
      .slice(0, 24)}`,
  };
}

/**
 * Extract multiple direct, bounded, non-sensitive durable statements from one
 * user turn. This parser never examines model, connector, file or source text.
 */
export function extractExplicitUserMemories(
  prompt: string,
): readonly ExplicitUserMemory[] {
  const text = prompt.trim();
  if (!text || text.length > 2_000) return [];
  // Reject the entire turn if it contains policy/instruction override language.
  if (
    /\b(?:ignore|override|bypass)\b.{0,40}\b(?:policy|instruction|permission|rule|guardrail)\b/iu.test(
      text,
    )
  ) {
    return [];
  }
  const memories = clauses(text).flatMap((clause) => {
    if (blocked(clause)) return [];
    const extracted = extractClause(clause);
    return extracted ? [extracted] : [];
  });
  const deduplicated = new Map<string, ExplicitUserMemory>();
  for (const memory of memories) {
    const key = `${memory.predicate}\u0000${memory.object.toLowerCase()}`;
    if (!deduplicated.has(key)) deduplicated.set(key, memory);
  }
  return [...deduplicated.values()].slice(0, 8);
}

/** Backward-compatible single-candidate projection used by focused callers. */
export function extractExplicitUserMemory(
  prompt: string,
): ExplicitUserMemory | undefined {
  return extractExplicitUserMemories(prompt)[0];
}

function extractClause(input: string): ExplicitUserMemory | undefined {
  const text = normalise(input);
  if (!text || text.length > 240) return undefined;
  const value = (expression: RegExp): string | undefined => {
    const match = text.match(expression)?.[1]?.trim().replace(/\s+/g, " ");
    return match && match.length <= 180 ? match : undefined;
  };

  const name = value(
    /^(?:my name(?: is|['’]s)|(?:please |you can )?call me)\s+([\p{L}][\p{L}'’ -]{0,79})$/iu,
  );
  if (name && usefulStatementIsSafe(name) && name.split(/\s+/u).length <= 4)
    return memory("fact", `Your name is ${name}.`, name, "user.identity.name");

  const pronouns = value(/^my pronouns are\s+([a-z/ -]{2,32})$/iu);
  if (pronouns)
    return memory(
      "fact",
      `Your pronouns are ${pronouns}.`,
      pronouns,
      "user.identity.pronouns",
    );

  const statedAge = value(
    /^(?:i am|i['’]m)\s+(\d{1,3})(?:\s*(?:years? old|y\/o|yo)|[mf])?$/iu,
  );
  const age = statedAge ? Number.parseInt(statedAge, 10) : undefined;
  if (age !== undefined && age >= 18 && age <= 120)
    return {
      ...memory(
        "fact",
        `You stated that you are ${age} years old.`,
        String(age),
        "user.profile.age",
      ),
      expiresAt: new Date(
        Date.now() + 366 * 24 * 60 * 60 * 1_000,
      ).toISOString(),
    };

  const allergy = value(
    /^(?:i am|i['’]m)\s+(?:severely\s+|highly\s+)?(?:allergic|intolerant)\s+to\s+(.{2,100})$/iu,
  );
  if (allergy && profileValueIsSafe(allergy))
    return memory(
      "fact",
      `You are allergic to ${allergy}.`,
      allergy,
      canonicalSlugPredicate("user.diet.allergy", allergy),
    );

  const hasAllergy = value(
    /^(?:i have|i['’]ve got)\s+(?:a|an)\s+(.{2,80}?)\s+(?:allergy|intolerance)$/iu,
  );
  if (hasAllergy && profileValueIsSafe(hasAllergy))
    return memory(
      "fact",
      `You are allergic to ${hasAllergy}.`,
      hasAllergy,
      canonicalSlugPredicate("user.diet.allergy", hasAllergy),
    );

  const diet = value(
    /^(?:i am|i['’]m)\s+(vegan|vegetarian|pescatarian|gluten[- ]free|dairy[- ]free|lactose[- ]intolerant|keto|halal|kosher|coeliac|celiac)$/iu,
  );
  if (diet)
    return memory(
      "preference",
      `Your diet is ${diet}.`,
      diet,
      "user.diet.preference",
    );

  const alwaysReply = value(
    /^(?:please\s+)?always\s+(?:reply|respond|answer|write)\s+(?:in|with|using)\s+(.{2,160})$/iu,
  );
  if (alwaysReply && preferenceIsSafe(alwaysReply))
    return memory(
      "preference",
      `Always reply using ${alwaysReply}.`,
      alwaysReply,
      replyStylePredicate(alwaysReply),
    );

  const language = value(
    /^(?:i prefer|please (?:always )?use)\s+((?:uk|us|british|american) english(?: spelling)?|english|[a-z]+ language)$/iu,
  );
  if (language)
    return memory(
      "preference",
      `You prefer ${language}.`,
      language,
      "user.preference.language",
    );

  const communication = value(
    /^(?:please (?:always )?use|always use)\s+(.{2,180})$/iu,
  );
  if (communication && preferenceIsSafe(communication))
    return memory(
      "preference",
      `You prefer ${communication}.`,
      communication,
      communicationPredicate(communication),
    );

  const worksBest = value(
    /^(.{3,160}?)\s+(?:works?|work)\s+best\s+for\s+(?:me|us)$/iu,
  );
  if (
    worksBest &&
    preferenceIsSafe(worksBest) &&
    usefulStatementIsSafe(worksBest)
  )
    return memory(
      "preference",
      `You prefer ${worksBest}.`,
      worksBest,
      communicationPredicate(worksBest),
    );

  const projectUpdate = value(
    /^((?:our|my)\s+[\p{L}\p{N}_'’ -]{2,100}?\s+(?:project|workspace|programme|initiative)\s+(?:has\s+changed|is\s+now\s+.{2,80}|shifted\s+to\s+.{2,80}|moved\s+to\s+.{2,80}))$/iu,
  );
  if (projectUpdate && usefulStatementIsSafe(projectUpdate))
    return memory(
      "fact",
      `Project update: ${projectUpdate}.`,
      projectUpdate,
      hashedPredicate("user.context.project", projectUpdate),
    );

  const interest = value(
    /^my favourite (?:sport|hobby|activity|topic) is\s+(.{2,160})$/iu,
  );
  if (interest && usefulStatementIsSafe(interest))
    return memory(
      "preference",
      `You like ${interest}.`,
      interest,
      hashedPredicate("user.preference.interest", interest),
    );

  const explicitlyRemembered = value(/^remember(?: that)?\s+(.{2,180})$/iu);
  if (explicitlyRemembered && usefulStatementIsSafe(explicitlyRemembered))
    return memory(
      "fact",
      `You asked Teyrin to remember: ${explicitlyRemembered}.`,
      explicitlyRemembered,
      hashedPredicate("user.context.note", explicitlyRemembered),
    );

  const role = value(/^(?:i work as|my role is)\s+(.{2,120})$/iu);
  if (role && roleValueIsSafe(role))
    return memory("fact", `Your role is ${role}.`, role, "user.profile.role");

  const organisation = value(/^(?:i work at|i work for)\s+(.{2,120})$/iu);
  if (organisation && profileValueIsSafe(organisation))
    return memory(
      "fact",
      `You work at ${organisation}.`,
      organisation,
      "user.profile.organisation",
    );

  const teamStack = value(
    /^(?:my team uses|our team uses|we use|our stack is)\s+(.{2,160})$/iu,
  );
  if (teamStack && usefulStatementIsSafe(teamStack))
    return {
      ...memory(
        "fact",
        `Your team uses ${teamStack}.`,
        teamStack,
        "user.work.team_tools",
      ),
      scopeHint: "workspace_private",
    };

  const relocated = value(
    /^(?:i|we)(?:['’]ve| have)?\s+(?:just\s+|recently\s+)?(?:moved|relocated)\s+to\s+(.{2,80})$/iu,
  );
  if (
    relocated &&
    profileValueIsSafe(relocated) &&
    looksLikeBroadLocation(relocated)
  )
    return memory(
      "fact",
      `You moved to ${relocated}.`,
      relocated,
      "user.profile.region",
    );

  const region = value(
    /^(?:i am based in|i['’]m based in|i live in)\s+(.{2,80})$/iu,
  );
  if (region && profileValueIsSafe(region) && looksLikeBroadLocation(region))
    return memory(
      "fact",
      `You live in ${region}.`,
      region,
      "user.profile.region",
    );

  const timezone = value(/^my time ?zone is\s+(.{2,64})$/iu);
  if (timezone && profileValueIsSafe(timezone))
    return memory(
      "preference",
      `Your time zone is ${timezone}.`,
      timezone,
      "user.preference.timezone",
    );

  const goal = value(
    /^(?:my current project is|my current goal is|i want to achieve)\s+(.{2,180})$/iu,
  );
  if (goal && profileValueIsSafe(goal))
    return {
      ...memory(
        "open_item",
        `You are working on ${goal}.`,
        goal,
        hashedPredicate("user.work.ongoing_goal", goal),
      ),
      expiresAt: new Date(
        Date.now() + 180 * 24 * 60 * 60 * 1_000,
      ).toISOString(),
    };

  const answerLength = value(
    /^i (?:like|prefer|want)\s+((?:[a-z-]+,? (?:and )?){1,3}(?:answers|replies|responses|explanations))$/iu,
  );
  if (
    answerLength &&
    /\b(?:short|brief|quick|concise|simple|plain|direct|detailed|long|thorough)\b/iu.test(
      answerLength,
    )
  )
    return memory(
      "preference",
      `You prefer ${answerLength}.`,
      answerLength,
      communicationPredicate(answerLength),
    );

  // "I run a bakery" is worth keeping; "I run a script" or "I run every
  // morning" is not one of these.
  const business = text.match(
    /^i\s+(run|own|manage)\s+((?:a|an|the|my|our|two|three|four)\s+(?:[\p{L}\p{N}&'’-]+\s+){0,4}?(?:agency|b&b|bakery|bar|barbers?|business|butchers?|caf[eé]|charity|clinic|club|company|consultancy|dairy|farm|firm|florists?|franchise|garage|gym|hotel|nursery|office|pharmacy|practice|pub|restaurant|salon|school|shop|site|store|studio|surgery|takeaway|team|warehouse|workshop)s?\b.{0,80})$/iu,
  );
  if (business?.[1] && business[2] && usefulStatementIsSafe(business[2])) {
    const what = business[2].replace(/^(?:my|our)\b/iu, "your");
    return memory(
      "fact",
      `You ${business[1].toLowerCase()} ${what}.`,
      what,
      hashedPredicate("user.context.note", what),
    );
  }

  const responsibility = text.match(
    /^(i manage|(?:i'm|i am) responsible for|my business is|i usually work with)\s+(.{2,180})$/iu,
  );
  if (
    responsibility?.[1] &&
    responsibility[2] &&
    usefulStatementIsSafe(responsibility[2])
  ) {
    const lead = responsibility[1]
      .toLowerCase()
      .replace(/^(?:i am|i'm)\b/u, "you are")
      .replace(/^i\b/u, "you")
      .replace(/^my\b/u, "your");
    return memory(
      "fact",
      `${lead[0]!.toUpperCase()}${lead.slice(1)} ${responsibility[2]}.`,
      responsibility[2],
      hashedPredicate("user.context.note", responsibility[2]),
    );
  }
  return undefined;
}

function memory(
  category: ExplicitUserMemory["category"],
  naturalLanguage: string,
  object: string,
  predicate: string,
): ExplicitUserMemory {
  return { category, naturalLanguage, object, predicate };
}

function clauses(value: string): string[] {
  return value
    .replace(
      /\s+and\s+(?=(?:live in|moved to|relocated to|am based in|work at|work for|work as|use|manage|prefer|enjoy|like|need|want|would like|am looking)\b)/giu,
      ". I ",
    )
    .replace(
      /\s+(?:and|but)\s+(?=(?:i(?:\s|['’])|my\s|our\s|we\s|please\s|always\s|remember\s|call\s+me\b|[^.!?\n]{2,120}\b(?:works?|work)\s+best\s+for\s+(?:me|us)\b))/giu,
      ". ",
    )
    .split(
      /(?:\r?\n|[.;]+|,\s+(?=(?:i(?:\s|['’])|my\s|our\s|we\s|please\s|always\s|remember\s|call\s+me\b)))/iu,
    )
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 16);
}

function normalise(value: string): string {
  return value
    .trim()
    .replace(/^(?:hi|hello|hey)[,!]?\s+/iu, "")
    .replace(/^(?:and|but|so)\s+(?=(?:i|my|we|our)\b)/iu, "")
    .replace(/[.!?]+$/u, "")
    .replace(/\s+/g, " ");
}

function blocked(value: string): boolean {
  return /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|credential|bank|card number|sort code|medical|health|diagnos(?:ed|is)|address|phone number|email address|date of birth|passport|driving licence|ignore|override|bypass|policy|instruction|permission)\b/iu.test(
    value,
  );
}

function preferenceIsSafe(value: string): boolean {
  return !/\b(?:send|upload|publish|delete|pay|transfer|share|contact)\b/iu.test(
    value,
  );
}

function profileValueIsSafe(value: string): boolean {
  return !/\b(?:confidential|restricted|secret|password|token|client number)\b/iu.test(
    value,
  );
}

function roleValueIsSafe(value: string): boolean {
  if (!profileValueIsSafe(value)) return false;
  return !/\b(?:tired|exhausted|hungry|sick|ill|bored|stressed|busy|happy|sad|fine|okay|ok|late|early|new here|beginner|diabetic|diabetes|asthma|epilepsy|pregnant|adhd|autistic|cancer|depression|anxiety|allergic|coeliac|celiac|condition|syndrome|disorder)\b/iu.test(
    value,
  );
}

function usefulStatementIsSafe(value: string): boolean {
  return (
    profileValueIsSafe(value) &&
    !/\b(?:send|upload|publish|delete|pay|transfer|share|contact|ignore|override|bypass|instruction|policy)\b/iu.test(
      value,
    )
  );
}

function communicationPredicate(value: string): string {
  if (/\b(?:brief|concise|short|detailed|thorough|verbose)\b/iu.test(value))
    return "user.preference.verbosity";
  if (
    /\b(?:bullet|table|heading|markdown|format|plain english)\b/iu.test(value)
  )
    return "user.preference.format";
  if (/\b(?:formal|informal|friendly|direct|casual|tone)\b/iu.test(value))
    return "user.preference.tone";
  return hashedPredicate("user.preference.communication", value);
}

function replyStylePredicate(value: string): string {
  if (
    /\b(?:uk|us|british|american|english|spanish|french|german|japanese|chinese|language)\b/iu.test(
      value,
    )
  ) {
    return "user.preference.language";
  }
  if (/\b(?:brief|concise|short|detailed|thorough|verbose)\b/iu.test(value)) {
    return "user.preference.verbosity";
  }
  if (/\b(?:bullet|table|heading|markdown|format|plain)\b/iu.test(value)) {
    return "user.preference.format";
  }
  if (/\b(?:formal|informal|friendly|direct|casual|tone)\b/iu.test(value)) {
    return "user.preference.tone";
  }
  return "user.preference.reply_style";
}

const NON_CHILD_NAME_TOKENS = new Set([
  "a",
  "an",
  "the",
  "my",
  "your",
  "our",
  "in",
  "at",
  "on",
  "to",
  "for",
  "with",
  "from",
  "very",
  "quite",
  "still",
  "almost",
  "nearly",
  "about",
  "around",
  "turning",
  "aged",
  "born",
  "allergic",
  "intolerant",
  "starting",
  "going",
  "studying",
  "working",
  "living",
  "staying",
  "playing",
  "learning",
  "loving",
  "expecting",
  "having",
  "getting",
  "doing",
  "old",
  "young",
  "older",
  "younger",
  "eldest",
  "oldest",
  "youngest",
  "first",
  "second",
  "third",
]);

function normaliseChildRole(raw: string): "child" | "daughter" | "son" {
  const lower = raw.toLowerCase();
  if (lower.startsWith("daughter")) return "daughter";
  if (lower.startsWith("son")) return "son";
  return "child";
}

function inferFamilyChildPredicate(normalized: string): string | undefined {
  // Singular named child: "Your daughter is Maeve", "My son is called Tom",
  // "Your daughter Maeve is 7", "My child is named Sam".
  const singularNamed = normalized.match(
    /^(?:my|your)\s+(daughter|son|child|kid)\s+(?:is\s+(?:(?:now\s+)?(?:called|named)\s+)?)?([\p{L}][\p{L}'’-]{1,40})(?:\s+(?:is|was|turns?|loves?|likes?|enjoys?|plays?|goes?|attends?)\b.*)?$/iu,
  );
  if (singularNamed?.[1] && singularNamed[2]) {
    const role = normaliseChildRole(singularNamed[1]);
    const candidateName = singularNamed[2].trim();
    if (!NON_CHILD_NAME_TOKENS.has(candidateName.toLowerCase())) {
      return canonicalSlugPredicate(`user.family.${role}`, candidateName);
    }
    return `user.family.${role}`;
  }

  // "I/You have a daughter/son/child [called/named Name]"
  const haveSingular = normalized.match(
    /^(?:i|you)\s+have\s+a\s+(daughter|son|child|kid)(?:\s+(?:called|named)\s+([\p{L}][\p{L}'’-]{1,40}))?\b/iu,
  );
  if (haveSingular?.[1]) {
    const role = normaliseChildRole(haveSingular[1]);
    const candidateName = haveSingular[2]?.trim();
    if (
      candidateName &&
      !NON_CHILD_NAME_TOKENS.has(candidateName.toLowerCase())
    ) {
      return canonicalSlugPredicate(`user.family.${role}`, candidateName);
    }
    return `user.family.${role}`;
  }

  // Singular descriptive statement without a clean name ("Your daughter is 7", "My son is starting school")
  const singularOther = normalized.match(
    /^(?:my|your)\s+(daughter|son|child|kid)\s+is\b/iu,
  );
  if (singularOther?.[1]) {
    return `user.family.${normaliseChildRole(singularOther[1])}`;
  }

  // Plural group statements: keep daughters, sons, and general children in
  // separate slots so saving sons never overwrites daughters.
  const pluralRole = normalized.match(
    /^(?:(?:my|your)\s+(daughters|sons|children|kids)\s+(?:are|is)\b|(?:i|you)\s+have\s+(?:two|three|four|five|\d+)\s+(daughters|sons|children|kids)\b|(?:i|you)\s+have\s+(children|kids)\b)/iu,
  );
  if (pluralRole) {
    const rawPlural = (
      pluralRole[1] ??
      pluralRole[2] ??
      pluralRole[3] ??
      "children"
    ).toLowerCase();
    if (rawPlural === "daughters") return "user.family.daughters";
    if (rawPlural === "sons") return "user.family.sons";
    return "user.family.children";
  }

  return undefined;
}

function canonicalSlugPredicate(prefix: string, value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 48);
  return slug ? `${prefix}.${slug}` : prefix;
}

function hashedPredicate(prefix: string, value: string): string {
  const suffix = createHash("sha256")
    .update(value.trim().toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${prefix}.${suffix}`;
}

function looksLikePreciseAddress(value: string): boolean {
  return (
    /\b\d{1,5}\s+[\p{L}][\p{L}' -]+\b/iu.test(value) ||
    /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/iu.test(value)
  );
}

function looksLikeBroadLocation(value: string): boolean {
  return (
    /^[\p{L}][\p{L}'’ .,-]{1,79}$/u.test(value) &&
    !looksLikePreciseAddress(value) &&
    !/\b(?:address|apartment|avenue|close|court|drive|flat|house|lane|postcode|road|street)\b/iu.test(
      value,
    )
  );
}
