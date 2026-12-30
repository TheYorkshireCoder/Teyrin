import type { SkillRecordV1 } from "./skills-studio.js";

/*
 * How particular trades expect their documents. Each says what the paperwork
 * needs and where a qualified person must take over; none gives medical,
 * legal or regulated financial advice, and none assumes one country's rules.
 */

const SOURCES =
  "Before writing, read every relevant file in this chat and look at the photos and drawings. Give the source of each fact: the file and page, photo, clause or cell. Never invent a name, date, reference, reading, price or test result: leave it as [to be confirmed] and list those gaps in your reply.";
const PLACE =
  "Work to the country it is for: take it from the files, or ask if it changes the answer. Use its currency, units, paper size, date order and the reader's language, and name its rules only when you have checked them on an official source and can give the link. Never carry one country's rules into another.";

const trade = (
  skill: Pick<SkillRecordV1, "category" | "description" | "name" | "title"> & {
    readonly body: readonly string[];
    readonly document: string;
    readonly example: string;
  },
): SkillRecordV1 => ({
  body: [
    `Help with {{document}}. Details: {{details}}`,
    "",
    SOURCES,
    "",
    PLACE,
    "",
    ...skill.body,
  ].join("\n"),
  canModifyPermissions: false,
  category: skill.category,
  description: skill.description,
  inputs: [
    {
      defaultValue: skill.document,
      key: "document",
      label: "What you need",
      placeholder: skill.example,
    },
    {
      defaultValue: "what is in this chat and its files",
      key: "details",
      label: "Details",
      placeholder: "Names, places, dates and anything else to go in",
    },
  ],
  mode: "ask",
  name: skill.name,
  readOnly: false,
  slashCommand: `/${skill.name}`,
  source: "built_in",
  title: skill.title,
  trust: "built_in",
});

export const TRADE_SKILLS_V1: readonly SkillRecordV1[] = [
  trade({
    body: [
      "Keep the original. Work in the file they gave you with documents.edit, so its layout, numbering and styles stay.",
      "- **Tender or bid questionnaire**: list every question with its limit, weighting and evidence asked for. Answer from the owner's own files; answer the question asked, first line first, then the proof. Stay inside each word or character limit and report the count. Mark any claim with nothing behind it. Check the submission date, format and attachments, and list what is missing.",
      "- **Form (PDF or Word)**: read the fields, fill them with fill_fields, or place_text where a printed form has none. Leave signatures, declarations, bank details, passwords and identity numbers for the person, and say which.",
      "- **Contract or policy mark-up**: use trackChanges, so every change can be accepted or refused, and add_comment to say why. Change as few words as possible. Compare with the standard terms or earlier version if there is one. Report parties, dates, money, liability, ending, renewal and anything unusual or missing, by clause. Say plainly that this is a review of the wording, not legal advice, and that a lawyer qualified in that country should check it before it is signed.",
      "- **Policy or staff document**: purpose, who it covers, the rules, who does what, how to raise a problem, review date and owner. Flag anything that depends on employment law for a qualified check.",
    ],
    category: "Business",
    description:
      "Answer a tender, bid or supplier questionnaire, fill in a PDF or Word form, mark up a contract, agreement, NDA or policy with tracked changes and comments, or write a staff policy.",
    document: "the tender, form or contract in this chat",
    example: "e.g. the supplier questionnaire, answered from our files",
    name: "tenders-forms-contracts",
    title: "Tenders, Forms and Contracts",
  }),
  trade({
    body: [
      "Go room by room and outside in the same order every time. Refer to each photo by number and describe only what it shows.",
      "- **Inspection report**: property, date, weather, who attended, limits (what was not seen or tested), then for each area: element, what was seen, condition rating with its key, what to do, how soon, photo. Start with a summary of the urgent items.",
      "- **Schedule of condition**: a table of location, element, description, defects with size and position, photo. Describe the state only; no cause, blame or repair unless asked.",
      "- **Inventory, check-in or check-out**: item, quantity, condition, cleanliness, photo; meter readings, keys and alarms as given. At check-out, compare line by line with check-in and separate fair wear from damage.",
      "- **Schedule of repairs or dilapidations**: clause, breach as described, remedy, quantity and cost, using documents.priced where there are prices.",
      "- **Listing or letting particulars**: facts from the files and measured areas with their basis; no claim the files don't support, and nothing that could shut out a protected group.",
      "A photo cannot prove what is behind a surface. Possible asbestos, structural movement, gas, electrical, fire or damp faults go to a qualified inspector, marked urgent where people may be at risk. This is not a valuation or a survey signed by a professional.",
    ],
    category: "Property",
    description:
      "Write a property inspection report, schedule of condition, inventory, check-in or check-out report, dilapidations or repairs schedule, or letting and sales particulars from notes and photos.",
    document: "the property report asked for",
    example: "e.g. a schedule of condition from these photos",
    name: "property-reports",
    title: "Property Reports",
  }),
  trade({
    body: [
      "Give every controlled document its number, revision, date, owner, approver and change history in a table at the top.",
      "- **Procedure or work instruction (SOP)**: purpose, scope, who does it, tools, materials and protective equipment, then numbered steps, one action each, with the setting, limit or picture that shows it was done right, checks and what to do when it goes wrong.",
      "- **Non-conformance, 8D or corrective action (CAPA)**: what was found against which requirement, how many, containment, cause shown by evidence (five whys or cause and effect), correction, prevention, owner, date, and how it will be shown to have worked. Keep cause separate from guess.",
      "- **Inspection or control plan**: characteristic, specification and tolerance, method, sample size, frequency, record, reaction. Work out pass and fail, averages and capability with formulas in Excel from the readings given; never fill in a reading.",
      "- **FMEA or risk assessment**: step, failure, effect, cause, present control, scores with their scale, action, owner, score afterwards.",
      "- **Audit report**: scope, criteria, evidence seen, findings graded by a stated scale, and what was not covered.",
      "- **Production, downtime or scrap report**: Excel with the raw figures on their own sheet, formulas and a chart. State how each measure, such as OEE, is worked out.",
      "Mark new procedures and risk assessments as draft until a competent person has checked them at the machine. Do not say a product or site is certified or compliant.",
    ],
    category: "Manufacturing",
    description:
      "Write a standard operating procedure (SOP), work instruction, non-conformance, 8D or CAPA report, control or inspection plan, FMEA, audit report, or production, downtime and scrap report.",
    document: "the quality or production document asked for",
    example: "e.g. an SOP for changing the die on press 4",
    name: "manufacturing-quality",
    title: "Manufacturing and Quality",
  }),
  trade({
    body: [
      "Build it in Excel with live formulas. Keep the source figures untouched on their own sheet, assumptions on another, and make every total trace back. Add checks that must equal zero: the balance sheet balances, cash agrees to the bank, the total agrees to the ledger. Report any that don't.",
      "- **Management accounts**: profit and loss, balance sheet and cash flow for the month and year to date, against budget and last year, with variances in money and per cent. Explain the variances the records explain, and list questions for the rest. Finish with a one-page summary and a few ratios with how each is worked out.",
      "- **Cash flow forecast**: 13 weeks or 12 months; opening balance, receipts by when customers really pay, payments by due date, wages, tax and loan dates as given, closing balance, and the lowest point. Show a worse case with the assumptions changed.",
      "- **Budget, break-even or pricing model**: inputs in one place, one formula per row, and a table showing what changes if the main inputs move.",
      "- **A home budget or starter template with no figures given** is the one place to put amounts in: use typical example figures for that household and country so it opens working, title them as examples to change, and say so in your reply. Never leave a page of empty cells.",
      "- **Reconciliation**: match by amount, date and reference; list what matches, what doesn't and why it might not; never force a balance.",
      "- **Aged debtors or creditors**: by days overdue from the due date, with a polite chasing message ready to check and send if asked.",
      "- **Quotes, invoices and payment applications**: use documents.priced, which works out tax and totals itself.",
      "Follow the accounting year, currency and tax names in the files. Tax rates and filing dates need an official source or the owner's word. This prepares figures for a person to review; it is not an audit, tax advice or investment advice.",
    ],
    category: "Finance",
    description:
      "Write management accounts, a cash flow forecast, budget, break-even, variance analysis, bank reconciliation or aged debtors report as a checked Excel workbook with a summary.",
    document: "the accounts or forecast asked for",
    example: "e.g. March management accounts from this trial balance",
    name: "accounts-and-cash-flow",
    title: "Accounts and Cash Flow",
  }),
  trade({
    body: [
      "- **Food safety plan (HACCP)**: what is made and for whom, flow of steps from delivery to serving, then for each step its hazards (biological, chemical, physical, allergen), control, whether it is critical, limit, check, who and how often, what to do if it fails, record. Take every limit from the country's food authority and give the link; where it can't be checked, write [limit to be confirmed].",
      "- **Allergen matrix**: dishes down the side, allergens across, using the list the country's law requires. Fill a cell only from a recipe, label or supplier specification; anything else is [check label], never no. Note where cross-contact is possible. State that the kitchen must check it against current labels before use.",
      "- **Recipe or dish costing**: Excel with ingredient, pack size, pack price, usable share, amount used, cost, portions, selling price, tax and margin, all by formula.",
      "- **Cleaning schedule, temperature log, opening and closing checks, delivery record**: a sheet ready to print with limits, blank spaces to fill by hand, initials and corrective action. Never fill in a reading or a signature.",
      "- **Rota**: Excel with hours, breaks and cost by formula; flag rest and hour limits only from a checked source.",
      "- **Menu, event sheet or staff guide**: covers, times, dishes, dietary needs as given, who does what.",
      "A trained person on site must check and sign a food safety plan before it is used. Give no medical or dietary treatment advice.",
    ],
    category: "Food and hospitality",
    description:
      "Write a food safety or HACCP plan, allergen matrix, recipe costing, cleaning schedule, temperature log, kitchen checklist, staff rota, menu or event sheet for a restaurant, café, hotel or caterer.",
    document: "the kitchen or hospitality document asked for",
    example: "e.g. a HACCP plan for a small bakery",
    name: "food-and-hospitality",
    title: "Food and Hospitality",
  }),
];
