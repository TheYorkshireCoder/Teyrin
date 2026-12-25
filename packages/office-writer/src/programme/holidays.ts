/*
 * Public holidays by rule, for the countries where most work is planned.
 *
 * Each rule is `when|name`:
 *   05-01        a date              05/1/1   the first Monday in May
 *   05/1/-1      the last Monday     05-24<1  the Monday on or before 24 May
 *   E+1, O+1     days from Western or Orthodox Easter Sunday
 *   I10-1        1 Shawwal, by the Umm al-Qura calendar     C1-1  lunar new year
 *   H1-15        15 Tishri, with months counted from Tishri
 *   spring, autumn, qingming, dongzhi   by the sun
 * `x3` after a date gives three days in a row and `@2024` starts it in 2024.
 * `!` keeps it from being moved off a weekend, `+` always moves it to the next
 * free weekday and `~` moves it off a Sunday only. `=3` and `=4` move it to the
 * nearest Monday, counting back from up to Wednesday or Thursday.
 */
import type { HolidayV1 } from "./calendar.js";

type Move =
  /** To the next free weekday. */
  | "next"
  /** Saturday to Friday, Sunday to Monday. */
  | "nearest"
  /** Only a Sunday moves, to the next free day. */
  | "sunday"
  | undefined;

interface CountryV1 {
  /** Days given in place of a weekend one. */
  readonly move?: Move;
  readonly name: string;
  /** States or regions with days of their own, added to the national ones. */
  readonly regions?: Readonly<
    Record<string, { readonly name: string; readonly rules: string }>
  >;
  /** Regions differ in ways not listed here. */
  readonly regional?: true;
  readonly rules: string;
  /** The usual working week, where it is not Monday to Friday. */
  readonly week?: readonly number[];
}

const NEW_YEAR = "01-01|New Year's Day";
const LABOUR = "05-01|Labour Day";
const CHRISTMAS = "12-25|Christmas Day";
const SUNDAY_TO_THURSDAY = [0, 1, 2, 3, 4];
const FITR = "I10-1x3|Eid al-Fitr";
const ADHA = "I12-9x4|Arafat Day and Eid al-Adha";

const COUNTRIES: Readonly<Record<string, CountryV1>> = {
  AE: {
    name: "United Arab Emirates",
    rules: `${NEW_YEAR};${FITR};${ADHA};I1-1|Islamic New Year;I3-12|Prophet's Birthday;12-02x2|National Day`,
  },
  AR: {
    name: "Argentina",
    rules: `${NEW_YEAR};E-48x2|Carnival;03-24|Memorial Day;04-02|Malvinas Day;E-2|Good Friday;${LABOUR};05-25|May Revolution Day;06-17=3|Güemes Day;06-20|Flag Day;07-09|Independence Day;08-17=3|San Martin Day;10-12=3|Cultural Diversity Day;11-20=3|National Sovereignty Day;12-08|Immaculate Conception;${CHRISTMAS}`,
  },
  AT: {
    name: "Austria",
    rules: `${NEW_YEAR};01-06|Epiphany;E+1|Easter Monday;${LABOUR};E+39|Ascension Day;E+50|Whit Monday;E+60|Corpus Christi;08-15|Assumption Day;10-26|National Day;11-01|All Saints' Day;12-08|Immaculate Conception;${CHRISTMAS};12-26|St Stephen's Day`,
  },
  AU: {
    move: "next",
    name: "Australia",
    regional: true,
    regions: {
      ACT: {
        name: "Australian Capital Territory",
        rules:
          "04-25|Anzac Day;03/1/2|Canberra Day;05-27>1!|Reconciliation Day;06/1/2|King's Birthday;10/1/1|Labour Day",
      },
      NSW: {
        name: "New South Wales",
        rules: "04-25|Anzac Day;06/1/2|King's Birthday;10/1/1|Labour Day",
      },
      QLD: {
        name: "Queensland",
        rules: "04-25~|Anzac Day;05/1/1|Labour Day;10/1/1|King's Birthday",
      },
      SA: {
        name: "South Australia",
        rules:
          "03/1/2|Adelaide Cup Day;06/1/2|King's Birthday;10/1/1|Labour Day",
      },
      TAS: {
        name: "Tasmania",
        rules: "03/1/2|Eight Hours Day;06/1/2|King's Birthday",
      },
      VIC: {
        name: "Victoria",
        rules:
          "03/1/2|Labour Day;06/1/2|King's Birthday;09/5/-1|Friday before the AFL Grand Final;11/2/1|Melbourne Cup Day",
      },
      WA: {
        name: "Western Australia",
        rules:
          "04-25|Anzac Day;03/1/1|Labour Day;06/1/1|Western Australia Day;09/1/-1|King's Birthday",
      },
    },
    rules: `${NEW_YEAR};01-26|Australia Day;E-2|Good Friday;E+1|Easter Monday;04-25!|Anzac Day;${CHRISTMAS};12-26|Boxing Day`,
  },
  BE: {
    name: "Belgium",
    rules: `${NEW_YEAR};E+1|Easter Monday;${LABOUR};E+39|Ascension Day;E+50|Whit Monday;07-21|National Day;08-15|Assumption Day;11-01|All Saints' Day;11-11|Armistice Day;${CHRISTMAS}`,
  },
  BG: {
    move: "next",
    name: "Bulgaria",
    rules: `${NEW_YEAR};03-03|Liberation Day;O-2|Good Friday;O+1|Easter Monday;${LABOUR};05-06|St George's Day;05-24|Culture and Literacy Day;09-06|Unification Day;09-22|Independence Day;12-24x3|Christmas`,
  },
  BR: {
    name: "Brazil",
    regional: true,
    rules: `${NEW_YEAR};E-48x2|Carnival;E-2|Good Friday;04-21|Tiradentes Day;${LABOUR};E+60|Corpus Christi;09-07|Independence Day;10-12|Our Lady of Aparecida;11-02|All Souls' Day;11-15|Republic Day;11-20@2024|Black Awareness Day;${CHRISTMAS}`,
  },
  CA: {
    move: "next",
    name: "Canada",
    regional: true,
    regions: {
      AB: {
        name: "Alberta",
        rules: "02/1/3|Family Day;11-11!|Remembrance Day",
      },
      BC: {
        name: "British Columbia",
        rules:
          "02/1/3|Family Day;08/1/1|British Columbia Day;09-30|Truth and Reconciliation Day;11-11!|Remembrance Day",
      },
      ON: {
        name: "Ontario",
        rules: "02/1/3|Family Day;12-26|Boxing Day",
      },
      QC: {
        name: "Quebec",
        rules: "06-24|National Holiday",
      },
    },
    rules: `${NEW_YEAR};E-2|Good Friday;05-24<1|Victoria Day;07-01|Canada Day;09/1/1|Labour Day;10/1/2|Thanksgiving;${CHRISTMAS}`,
  },
  CH: {
    name: "Switzerland",
    regional: true,
    rules: `${NEW_YEAR};E-2|Good Friday;E+1|Easter Monday;E+39|Ascension Day;E+50|Whit Monday;08-01|National Day;${CHRISTMAS};12-26|St Stephen's Day`,
  },
  CL: {
    name: "Chile",
    rules: `${NEW_YEAR};E-2x2|Good Friday and Holy Saturday;${LABOUR};05-21|Navy Day;winter|Indigenous Peoples Day;06-29=4|St Peter and St Paul;07-16|Our Lady of Mount Carmel;08-15|Assumption Day;09-18x2|Independence and Army Days;10-12=4|Meeting of Two Worlds Day;11-01|All Saints' Day;12-08|Immaculate Conception;${CHRISTMAS}`,
  },
  CN: {
    name: "China",
    rules: `${NEW_YEAR};C1-1-1x8|Spring Festival;qingming|Qingming Festival;05-01x2|Labour Day;C5-5|Dragon Boat Festival;C8-15|Mid-Autumn Festival;10-01x7|National Day`,
  },
  CO: {
    name: "Colombia",
    rules: `${NEW_YEAR};01-06>1|Epiphany;03-19>1|St Joseph's Day;E-3x2|Maundy Thursday and Good Friday;${LABOUR};E+43|Ascension Day;E+64|Corpus Christi;E+71|Sacred Heart;06-29>1|St Peter and St Paul;07-09>1@2026|Virgin of Chiquinquira;07-20|Independence Day;08-07|Battle of Boyaca;08-15>1|Assumption Day;10-12>1|Ethnic Diversity Day;11-01>1|All Saints' Day;11-11>1|Independence of Cartagena;12-08|Immaculate Conception;${CHRISTMAS}`,
  },
  CZ: {
    name: "Czechia",
    rules: `${NEW_YEAR};E-2|Good Friday;E+1|Easter Monday;${LABOUR};05-08|Liberation Day;07-05x2|Cyril and Methodius, and Jan Hus Days;09-28|Statehood Day;10-28|Independence Day;11-17|Freedom Day;12-24x3|Christmas`,
  },
  DE: {
    name: "Germany",
    regional: true,
    regions: {
      BB: { name: "Brandenburg", rules: "10-31|Reformation Day" },
      BE: { name: "Berlin", rules: "03-08|International Women's Day" },
      BW: {
        name: "Baden-Württemberg",
        rules: "01-06|Epiphany;E+60|Corpus Christi;11-01|All Saints' Day",
      },
      BY: {
        name: "Bavaria",
        rules:
          "01-06|Epiphany;E+60|Corpus Christi;08-15|Assumption Day;11-01|All Saints' Day",
      },
      HB: { name: "Bremen", rules: "10-31|Reformation Day" },
      HE: { name: "Hesse", rules: "E+60|Corpus Christi" },
      HH: { name: "Hamburg", rules: "10-31|Reformation Day" },
      MV: {
        name: "Mecklenburg-Western Pomerania",
        rules: "03-08|International Women's Day;10-31|Reformation Day",
      },
      NI: { name: "Lower Saxony", rules: "10-31|Reformation Day" },
      NW: {
        name: "North Rhine-Westphalia",
        rules: "E+60|Corpus Christi;11-01|All Saints' Day",
      },
      RP: {
        name: "Rhineland-Palatinate",
        rules: "E+60|Corpus Christi;11-01|All Saints' Day",
      },
      SH: { name: "Schleswig-Holstein", rules: "10-31|Reformation Day" },
      SL: {
        name: "Saarland",
        rules: "E+60|Corpus Christi;08-15|Assumption Day;11-01|All Saints' Day",
      },
      SN: {
        name: "Saxony",
        rules: "10-31|Reformation Day;11-22<3|Repentance Day",
      },
      ST: {
        name: "Saxony-Anhalt",
        rules: "01-06|Epiphany;10-31|Reformation Day",
      },
      TH: {
        name: "Thuringia",
        rules: "09-20|Children's Day;10-31|Reformation Day",
      },
    },
    rules: `${NEW_YEAR};E-2|Good Friday;E+1|Easter Monday;${LABOUR};E+39|Ascension Day;E+50|Whit Monday;10-03|German Unity Day;12-25x2|Christmas`,
  },
  DK: {
    name: "Denmark",
    rules: `${NEW_YEAR};E-3x2|Maundy Thursday and Good Friday;E+1|Easter Monday;E+39|Ascension Day;E+50|Whit Monday;12-25x2|Christmas`,
  },
  EE: {
    name: "Estonia",
    rules: `${NEW_YEAR};02-24|Independence Day;E-2|Good Friday;${LABOUR};06-23x2|Victory Day and Midsummer;08-20|Restoration of Independence;12-24x3|Christmas`,
  },
  EG: {
    name: "Egypt",
    rules: `01-07|Coptic Christmas;01-25|Revolution Day;O+1|Sham El Nessim;04-25|Sinai Liberation Day;${LABOUR};06-30|30 June Revolution;07-23|Revolution Day;10-06|Armed Forces Day;${FITR};I12-9x5|Arafat Day and Eid al-Adha;I1-1|Islamic New Year;I3-12|Prophet's Birthday`,
    week: SUNDAY_TO_THURSDAY,
  },
  ES: {
    name: "Spain",
    regional: true,
    rules: `${NEW_YEAR};01-06|Epiphany;E-2|Good Friday;${LABOUR};08-15|Assumption Day;10-12|National Day;11-01|All Saints' Day;12-06|Constitution Day;12-08|Immaculate Conception;${CHRISTMAS}`,
  },
  FI: {
    name: "Finland",
    rules: `${NEW_YEAR};01-06|Epiphany;E-2|Good Friday;E+1|Easter Monday;${LABOUR};E+39|Ascension Day;06-19>5|Midsummer Eve;12-06|Independence Day;12-24x3|Christmas`,
  },
  FR: {
    name: "France",
    rules: `${NEW_YEAR};E+1|Easter Monday;${LABOUR};05-08|Victory Day;E+39|Ascension Day;E+50|Whit Monday;07-14|Bastille Day;08-15|Assumption Day;11-01|All Saints' Day;11-11|Armistice Day;${CHRISTMAS}`,
  },
  GB: {
    move: "next",
    name: "United Kingdom",
    regions: {
      ENG: {
        name: "England and Wales",
        rules: "E+1|Easter Monday;08/1/-1|Summer bank holiday",
      },
      NIR: {
        name: "Northern Ireland",
        rules:
          "03-17|St Patrick's Day;E+1|Easter Monday;07-12|Battle of the Boyne;08/1/-1|Summer bank holiday",
      },
      SCT: {
        name: "Scotland",
        rules:
          "01-02|2 January;08/1/1|Summer bank holiday;11-30|St Andrew's Day",
      },
    },
    rules: `${NEW_YEAR};E-2|Good Friday;05/1/1|Early May bank holiday;05/1/-1|Spring bank holiday;${CHRISTMAS};12-26|Boxing Day`,
  },
  GR: {
    name: "Greece",
    rules: `${NEW_YEAR};01-06|Epiphany;O-48|Clean Monday;03-25|Independence Day;O-2|Good Friday;O+1|Easter Monday;${LABOUR};O+50|Whit Monday;08-15|Assumption Day;10-28|Ohi Day;12-25x2|Christmas`,
  },
  HK: {
    move: "sunday",
    name: "Hong Kong",
    rules: `${NEW_YEAR};C1-1x3|Lunar New Year;E-2!|Good Friday;E-1!|Day after Good Friday;E+1|Easter Monday;qingming|Ching Ming Festival;${LABOUR};C4-8|Buddha's Birthday;C5-5|Tuen Ng Festival;07-01|HKSAR Establishment Day;C8-16|Day after Mid-Autumn Festival;10-01|National Day;C9-9|Chung Yeung Festival;12-25x2|Christmas`,
  },
  HR: {
    name: "Croatia",
    rules: `${NEW_YEAR};01-06|Epiphany;E+1|Easter Monday;${LABOUR};05-30|Statehood Day;E+60|Corpus Christi;06-22|Anti-Fascist Struggle Day;08-05|Victory Day;08-15|Assumption Day;11-01|All Saints' Day;11-18|Remembrance Day;12-25x2|Christmas`,
  },
  HU: {
    name: "Hungary",
    rules: `${NEW_YEAR};03-15|Revolution Day;E-2|Good Friday;E+1|Easter Monday;${LABOUR};E+50|Whit Monday;08-20|St Stephen's Day;10-23|Republic Day;11-01|All Saints' Day;12-24@2024|Christmas Eve;12-25x2|Christmas`,
  },
  ID: {
    name: "Indonesia",
    rules: `${NEW_YEAR};I7-27|Ascension of the Prophet;C1-1|Chinese New Year;E-2|Good Friday;${LABOUR};E+39|Ascension Day;06-01|Pancasila Day;I10-1x2|Eid al-Fitr;I12-10|Eid al-Adha;I1-1|Islamic New Year;08-17|Independence Day;I3-12|Prophet's Birthday;${CHRISTMAS}`,
  },
  IE: {
    move: "next",
    name: "Ireland",
    rules: `${NEW_YEAR};brigid|St Brigid's Day;03-17|St Patrick's Day;E+1|Easter Monday;05/1/1|May bank holiday;06/1/1|June bank holiday;08/1/1|August bank holiday;10/1/-1|October bank holiday;${CHRISTMAS};12-26|St Stephen's Day`,
  },
  IL: {
    name: "Israel",
    rules:
      "H1-1x2|Rosh Hashanah;H1-10|Yom Kippur;H1-15|Sukkot;H1-22|Simchat Torah;H7-15|Passover;H7-21|Seventh day of Passover;iyar|Independence Day;H9-6|Shavuot",
    week: SUNDAY_TO_THURSDAY,
  },
  IN: {
    name: "India",
    regional: true,
    rules: `01-26|Republic Day;08-15|Independence Day;10-02|Gandhi Jayanti;E-2|Good Friday;I10-1|Eid al-Fitr;I12-10|Eid al-Adha;diwali|Diwali;${CHRISTMAS}`,
    week: [1, 2, 3, 4, 5, 6],
  },
  IT: {
    name: "Italy",
    rules: `${NEW_YEAR};01-06|Epiphany;E+1|Easter Monday;04-25|Liberation Day;${LABOUR};06-02|Republic Day;08-15|Assumption Day;10-04@2026|St Francis' Day;11-01|All Saints' Day;12-08|Immaculate Conception;12-25x2|Christmas`,
  },
  JP: {
    move: "sunday",
    name: "Japan",
    rules:
      "01-01|New Year's Day;01/1/2|Coming of Age Day;02-11|National Foundation Day;02-23|Emperor's Birthday;spring|Spring Equinox;04-29|Showa Day;05-03x3|Golden Week;07/1/3|Marine Day;08-11|Mountain Day;09/1/3|Respect for the Aged Day;autumn|Autumn Equinox;10/1/2|Sports Day;11-03|Culture Day;11-23|Labour Thanksgiving Day",
  },
  KE: {
    move: "sunday",
    name: "Kenya",
    rules: `${NEW_YEAR};E-2|Good Friday;E+1|Easter Monday;${LABOUR};06-01|Madaraka Day;I10-1|Eid al-Fitr;I12-10|Eid al-Adha;10-10|Mazingira Day;10-20|Mashujaa Day;12-12|Jamhuri Day;12-25x2|Christmas`,
  },
  KR: {
    move: "next",
    name: "South Korea",
    rules: `01-01!|New Year's Day;C1-1-1x3~|Lunar New Year;03-01|Independence Movement Day;${LABOUR};05-05|Children's Day;C4-8|Buddha's Birthday;06-06!|Memorial Day;07-17@2026|Constitution Day;08-15|Liberation Day;C8-15-1x3~|Chuseok;10-03|National Foundation Day;10-09|Hangeul Day;${CHRISTMAS}`,
  },
  LT: {
    name: "Lithuania",
    rules: `${NEW_YEAR};02-16|Independence Day;03-11|Restoration of Independence;E+1|Easter Monday;${LABOUR};06-24|Midsummer;07-06|Statehood Day;08-15|Assumption Day;11-01x2|All Saints' and All Souls' Days;12-24x3|Christmas`,
  },
  LU: {
    name: "Luxembourg",
    rules: `${NEW_YEAR};E+1|Easter Monday;${LABOUR};05-09|Europe Day;E+39|Ascension Day;E+50|Whit Monday;06-23|National Day;08-15|Assumption Day;11-01|All Saints' Day;12-25x2|Christmas`,
  },
  LV: {
    name: "Latvia",
    rules: `${NEW_YEAR};E-2|Good Friday;E+1|Easter Monday;${LABOUR};05-04+|Restoration of Independence;06-23x2|Midsummer;11-18+|Proclamation Day;12-24x3|Christmas;12-31|New Year's Eve`,
  },
  MX: {
    name: "Mexico",
    rules: `${NEW_YEAR};02/1/1|Constitution Day;03/1/3|Benito Juarez's Birthday;${LABOUR};09-16|Independence Day;11/1/3|Revolution Day;${CHRISTMAS}`,
  },
  MY: {
    move: "sunday",
    name: "Malaysia",
    regional: true,
    rules: `${NEW_YEAR};C1-1x2|Chinese New Year;I10-1x2|Hari Raya Aidilfitri;${LABOUR};06/1/1|King's Birthday;I12-10|Hari Raya Haji;I1-1|Islamic New Year;08-31|National Day;I3-12|Prophet's Birthday;09-16|Malaysia Day;diwali|Deepavali;${CHRISTMAS}`,
  },
  NG: {
    move: "next",
    name: "Nigeria",
    rules: `${NEW_YEAR};E-2|Good Friday;E+1|Easter Monday;${LABOUR};I10-1x2|Eid al-Fitr;06-12|Democracy Day;I12-10x2|Eid al-Adha;I3-12|Prophet's Birthday;10-01|Independence Day;12-25x2|Christmas`,
  },
  NL: {
    name: "Netherlands",
    rules: `${NEW_YEAR};E+1|Easter Monday;04-27|King's Day;E+39|Ascension Day;E+50|Whit Monday;12-25x2|Christmas`,
  },
  NO: {
    name: "Norway",
    rules: `${NEW_YEAR};E-3x2|Maundy Thursday and Good Friday;E+1|Easter Monday;${LABOUR};05-17|Constitution Day;E+39|Ascension Day;E+50|Whit Monday;12-25x2|Christmas`,
  },
  NZ: {
    move: "next",
    name: "New Zealand",
    regional: true,
    rules: `${NEW_YEAR};01-02|Day after New Year's Day;02-06|Waitangi Day;E-2|Good Friday;E+1|Easter Monday;04-25|Anzac Day;06/1/1|King's Birthday;matariki|Matariki;10/1/4|Labour Day;${CHRISTMAS};12-26|Boxing Day`,
  },
  PE: {
    name: "Peru",
    rules: `${NEW_YEAR};E-3x2|Maundy Thursday and Good Friday;${LABOUR};06-07|Flag Day;06-29|St Peter and St Paul;07-23|Air Force Day;07-28x2|Independence Day;08-06|Battle of Junin;08-30|St Rose of Lima;10-08|Battle of Angamos;11-01|All Saints' Day;12-08|Immaculate Conception;12-09|Battle of Ayacucho;${CHRISTMAS}`,
    week: [1, 2, 3, 4, 5, 6],
  },
  PH: {
    name: "Philippines",
    rules: `${NEW_YEAR};E-3x2|Maundy Thursday and Good Friday;04-09|Day of Valour;${LABOUR};I10-1|Eid al-Fitr;I12-10|Eid al-Adha;06-12|Independence Day;08/1/-1|National Heroes Day;11-01|All Saints' Day;11-30|Bonifacio Day;12-08|Immaculate Conception;${CHRISTMAS};12-30|Rizal Day`,
  },
  PL: {
    name: "Poland",
    rules: `${NEW_YEAR};01-06|Epiphany;E+1|Easter Monday;${LABOUR};05-03|Constitution Day;E+60|Corpus Christi;08-15|Assumption Day;11-01|All Saints' Day;11-11|Independence Day;12-24@2025|Christmas Eve;12-25x2|Christmas`,
  },
  PT: {
    name: "Portugal",
    rules: `${NEW_YEAR};E-2|Good Friday;04-25|Freedom Day;${LABOUR};E+60|Corpus Christi;06-10|Portugal Day;08-15|Assumption Day;10-05|Republic Day;11-01|All Saints' Day;12-01|Restoration of Independence;12-08|Immaculate Conception;${CHRISTMAS}`,
  },
  QA: {
    name: "Qatar",
    rules: `02/2/2|National Sports Day;${FITR};${ADHA};12-18|National Day`,
    week: SUNDAY_TO_THURSDAY,
  },
  RO: {
    name: "Romania",
    rules: `01-01x2|New Year;01-06x2|Epiphany and St John's Day;01-24|Unification Day;O-2|Good Friday;O+1|Easter Monday;${LABOUR};06-01|Children's Day;O+50|Whit Monday;08-15|Assumption Day;11-30|St Andrew's Day;12-01|National Day;12-25x2|Christmas`,
  },
  SA: {
    name: "Saudi Arabia",
    rules: `02-22|Founding Day;I10-1-1x4|Eid al-Fitr;${ADHA};09-23|National Day`,
    week: SUNDAY_TO_THURSDAY,
  },
  SE: {
    name: "Sweden",
    rules: `${NEW_YEAR};01-06|Epiphany;E-2|Good Friday;E+1|Easter Monday;${LABOUR};E+39|Ascension Day;06-06|National Day;06-19>5|Midsummer Eve;12-24x3|Christmas;12-31|New Year's Eve`,
  },
  SG: {
    move: "sunday",
    name: "Singapore",
    rules: `${NEW_YEAR};C1-1x2|Chinese New Year;I10-1|Hari Raya Puasa;E-2|Good Friday;${LABOUR};I12-10|Hari Raya Haji;C4-15|Vesak Day;08-09|National Day;diwali|Deepavali;${CHRISTMAS}`,
  },
  SI: {
    name: "Slovenia",
    rules: `01-01x2|New Year;02-08|Culture Day;E+1|Easter Monday;04-27|Resistance Day;05-01x2|Labour Day;06-25|Statehood Day;08-15|Assumption Day;10-31|Reformation Day;11-01|All Saints' Day;12-25x2|Christmas`,
  },
  SK: {
    name: "Slovakia",
    rules: `${NEW_YEAR};01-06|Epiphany;E-2|Good Friday;E+1|Easter Monday;${LABOUR};07-05|Cyril and Methodius Day;08-29|National Uprising Day;11-01|All Saints' Day;12-24x3|Christmas`,
  },
  TH: {
    move: "next",
    name: "Thailand",
    rules: `${NEW_YEAR};04-06|Chakri Day;04-13x3|Songkran;${LABOUR};05-04|Coronation Day;06-03|Queen's Birthday;07-28|King's Birthday;08-12|Mother's Day;10-13|King Bhumibol Memorial Day;10-23|Chulalongkorn Day;12-05|Father's Day;12-10|Constitution Day;12-31|New Year's Eve`,
  },
  TR: {
    name: "Türkiye",
    rules: `${NEW_YEAR};I10-1x3|Ramadan Feast;04-23|National Sovereignty Day;${LABOUR};05-19|Youth and Sports Day;I12-10x4|Feast of the Sacrifice;07-15|Democracy Day;08-30|Victory Day;10-29|Republic Day`,
  },
  TW: {
    move: "nearest",
    name: "Taiwan",
    rules: `${NEW_YEAR};C1-1-2x5+|Lunar New Year;02-28|Peace Memorial Day;04-04|Children's Day;qingming|Tomb Sweeping Day;${LABOUR};C5-5|Dragon Boat Festival;C8-15|Mid-Autumn Festival;09-28|Teachers' Day;10-10|National Day;10-25|Retrocession Day;12-25|Constitution Day`,
  },
  US: {
    move: "nearest",
    name: "United States",
    regional: true,
    rules: `${NEW_YEAR};01/1/3|Martin Luther King Jr. Day;02/1/3|Presidents' Day;05/1/-1|Memorial Day;06-19|Juneteenth;07-04|Independence Day;09/1/1|Labor Day;10/1/2|Columbus Day;11-11|Veterans Day;11/4/4|Thanksgiving;${CHRISTMAS}`,
  },
  VN: {
    move: "next",
    name: "Vietnam",
    rules: `${NEW_YEAR};C1-1-1x5|Tet;C3-10|Hung Kings' Day;04-30|Reunification Day;${LABOUR};09-02|National Day;11-24@2026|Culture Day`,
  },
  ZA: {
    move: "sunday",
    name: "South Africa",
    rules: `${NEW_YEAR};03-21|Human Rights Day;E-2|Good Friday;E+1|Family Day;04-27|Freedom Day;05-01|Workers' Day;06-16|Youth Day;08-09|National Women's Day;09-24|Heritage Day;12-16|Day of Reconciliation;12-25x2|Christmas`,
  },
};

/** Older names for the parts of the United Kingdom, still accepted. */
const FORMER: Readonly<Record<string, string>> = {
  england_wales: "GB-ENG",
  northern_ireland: "GB-NIR",
  scotland: "GB-SCT",
};

const dayOf = (year: number, month: number, day: number) =>
  Math.round(Date.UTC(year, month - 1, day) / 86_400_000);
const weekdayOf = (day: number) => (((day + 4) % 7) + 7) % 7;

/** Western Easter, or Orthodox Easter by the Julian calendar. */
function easter(year: number, orthodox: boolean): number {
  if (orthodox) {
    const d = (19 * (year % 19) + 15) % 30;
    const e = (2 * (year % 4) + 4 * (year % 7) - d + 34) % 7;
    const month = Math.floor((d + e + 114) / 31);
    // The two calendars are 13 days apart until the year 2100.
    return dayOf(year, month, ((d + e + 114) % 31) + 1) + 13;
  }
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - Math.floor(b / 4) - g + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return dayOf(year, month, ((h + l - 7 * m + 114) % 31) + 1);
}

const readers = new Map<string, Intl.DateTimeFormat>();
const lunarYears = new Map<string, ReadonlyMap<string, readonly number[]>>();

/** Every day of a year by its month and day in another calendar. */
function lunarYear(calendar: string, year: number) {
  const key = `${calendar} ${year}`;
  const known = lunarYears.get(key);
  if (known) return known;
  let reader = readers.get(calendar);
  if (!reader) {
    reader = new Intl.DateTimeFormat(`en-u-ca-${calendar}`, {
      day: "numeric",
      month: calendar === "hebrew" ? "long" : "numeric",
      timeZone: "UTC",
    });
    readers.set(calendar, reader);
  }
  const days = new Map<string, number[]>();
  for (let day = dayOf(year, 1, 1); day < dayOf(year + 1, 1, 1); day += 1) {
    const parts = reader.formatToParts(day * 86_400_000);
    const part = (type: string) =>
      parts.find((one) => one.type === type)?.value ?? "";
    // A leap month is written "4bis"; its festivals stay in the first one.
    const name = `${part("month")}-${part("day")}`;
    days.set(name, [...(days.get(name) ?? []), day]);
  }
  if (lunarYears.size > 200) lunarYears.clear();
  lunarYears.set(key, days);
  return days;
}

/** New moons are read on the clock of the country whose calendar it is. */
const MOON_CLOCK: Readonly<Record<string, number>> = { KR: 9, VN: 7 };

/**
 * The new moon nearest a day, in days since 1970 (Meeus, chapter 49; good to
 * about a minute). The system's lunar calendar is a day out in some years,
 * such as 2027 and 2030, when the moon turns close to midnight.
 */
function newMoonNear(day: number): number {
  const k = Math.round((day - 10_962.6) / 29.530588861);
  const t = k / 1236.85;
  const rad = Math.PI / 180;
  const sin = (degrees: number) => Math.sin(degrees * rad);
  const e = 1 - 0.002516 * t - 0.0000074 * t * t;
  const m = 2.5534 + 29.1053567 * k - 0.0000014 * t * t;
  const n =
    201.5643 + 385.81693528 * k + 0.0107582 * t * t + 0.00001238 * t ** 3;
  const f = 160.7108 + 390.67050284 * k - 0.0016118 * t * t;
  const o = 124.7746 - 1.56375588 * k + 0.0020672 * t * t;
  const julian =
    2451550.09766 +
    29.530588861 * k +
    0.00015437 * t * t -
    0.4072 * sin(n) +
    0.17241 * e * sin(m) +
    0.01608 * sin(2 * n) +
    0.01039 * sin(2 * f) +
    0.00739 * e * sin(n - m) -
    0.00514 * e * sin(n + m) +
    0.00208 * e * e * sin(2 * m) -
    0.00111 * sin(n - 2 * f) -
    0.00057 * sin(n + 2 * f) +
    0.00056 * e * sin(2 * n + m) -
    0.00042 * sin(3 * n) +
    0.00042 * e * sin(m + 2 * f) +
    0.00038 * e * sin(m - 2 * f) -
    0.00024 * e * sin(2 * n - m) -
    0.00017 * sin(o) +
    0.000325 * sin(299.77 + 0.107408 * k - 0.009173 * t * t) +
    0.000165 * sin(251.88 + 0.016321 * k) +
    0.000164 * sin(251.83 + 26.651886 * k);
  // The clock kept by the Earth's turning runs about 70 seconds behind.
  return julian - 2_440_587.5 - 70 / 86_400;
}

const HEBREW: Readonly<Record<string, string>> = {
  "1": "Tishri",
  "7": "Nisan",
  "8": "Iyar",
  "9": "Sivan",
};
/** Gazetted dates: the star cluster's rising is set by a committee. */
const MATARIKI: Readonly<Record<number, string>> = {
  2025: "06-20",
  2026: "07-10",
  2027: "06-25",
  2028: "07-14",
  2029: "07-06",
  2030: "06-21",
  2031: "07-11",
  2032: "07-02",
  2033: "06-24",
  2034: "07-07",
  2035: "06-29",
  2036: "07-18",
  2037: "07-10",
  2038: "06-25",
  2039: "07-15",
  2040: "07-06",
};

const SUN: Readonly<Record<string, readonly [number, number]>> = {
  autumn: [9, 23.2488],
  spring: [3, 20.8431],
  winter: [6, 21.04],
};

/** The first days a rule falls on in a year; a lunar one can come twice. */
function when(rule: string, year: number, clock: number): readonly number[] {
  const sun = SUN[rule];
  if (sun) {
    const since = year - 1980;
    const day = Math.floor(sun[1] + 0.242194 * since - Math.floor(since / 4));
    return [dayOf(year, sun[0], day)];
  }
  if (rule === "brigid") {
    const first = dayOf(year, 2, 1);
    return weekdayOf(first) === 5 ? [first] : when("02/1/1", year, clock);
  }
  if (rule === "iyar") {
    // Kept off the Sabbath and the days that touch it.
    const move: Readonly<Record<number, number>> = { 1: 1, 5: -1, 6: -2 };
    return when("H8-5", year, clock).map(
      (day) => day + (move[weekdayOf(day)] ?? 0),
    );
  }
  if (rule === "diwali") {
    // The evening with no moon while the sun is in Libra, on India's clock.
    const from = dayOf(year, 10, 17);
    let moon = newMoonNear(from);
    if (moon < from) moon = newMoonNear(from + 29);
    return [Math.floor(moon + 5.5 / 24 - 17.75 / 24)];
  }
  if (rule === "qingming") {
    const short = year % 100;
    return [
      dayOf(year, 4, Math.floor(short * 0.2422 + 4.81) - Math.floor(short / 4)),
    ];
  }
  if (rule === "matariki") {
    const date = MATARIKI[year];
    return date ? when(date, year, clock) : [];
  }
  const relative = /^([EO])([+-]\d+)$/u.exec(rule);
  if (relative)
    return [easter(year, relative[1] === "O") + Number(relative[2])];
  const lunar = /^([CHI])(\d+)-(\d+)([+-]\d+)?$/u.exec(rule);
  if (lunar) {
    const [, kind, month, day, shift] = lunar;
    const calendar =
      kind === "C" ? "chinese" : kind === "H" ? "hebrew" : "islamic-umalqura";
    const name = kind === "H" ? HEBREW[month!]! : month!;
    const found = lunarYear(calendar, year);
    if (kind !== "C")
      return (found.get(`${name}-${day}`) ?? []).map(
        (one) => one + Number(shift ?? 0),
      );
    return (found.get(`${name}-1`) ?? []).map(
      (one) =>
        Math.floor(newMoonNear(one) + clock / 24) +
        Number(day) -
        1 +
        Number(shift ?? 0),
    );
  }
  const nth = /^(\d\d)\/(\d)\/(-?\d)$/u.exec(rule);
  if (nth) {
    const [month, wanted, count] = nth.slice(1).map(Number) as [
      number,
      number,
      number,
    ];
    if (count < 0) {
      const last = dayOf(year, month + 1, 1) - 1;
      return [last - ((weekdayOf(last) - wanted + 7) % 7)];
    }
    const first = dayOf(year, month, 1);
    return [first + ((wanted - weekdayOf(first) + 7) % 7) + (count - 1) * 7];
  }
  const near = /^(\d\d)-(\d\d)(?:([<>=])(\d))?$/u.exec(rule)!;
  const base = dayOf(year, Number(near[1]), Number(near[2]));
  if (!near[3]) return [base];
  const wanted = Number(near[4]);
  if (near[3] === "=") {
    const on = weekdayOf(base);
    if (on < 2 || on === 6) return [base];
    return [on <= wanted ? base - on + 1 : base + 8 - on];
  }
  return [
    near[3] === ">"
      ? base + ((wanted - weekdayOf(base) + 7) % 7)
      : base - ((weekdayOf(base) - wanted + 7) % 7),
  ];
}

export interface HolidayCalendarV1 {
  /** What a planner should check, in plain words. */
  readonly caution?: string;
  readonly code: string;
  readonly name: string;
  readonly workingDays: readonly number[];
}

/** The codes there are rules for, regions included. */
export const HOLIDAY_CODES: readonly string[] = Object.entries(
  COUNTRIES,
).flatMap(([code, one]) => [
  code,
  ...Object.keys(one.regions ?? {}).map((region) => `${code}-${region}`),
]);

function find(code: string) {
  const [country, region] = (FORMER[code] ?? code).toUpperCase().split(/[-_]/u);
  const found = COUNTRIES[country === "UK" ? "GB" : (country ?? "")];
  if (!found) return undefined;
  // The United Kingdom has no days in common beyond its parts' own.
  const part = region ?? (found.name === "United Kingdom" ? "ENG" : undefined);
  const own =
    part === undefined
      ? undefined
      : found.regions?.[part === "WLS" || part === "EAW" ? "ENG" : part];
  return {
    country: found,
    countryCode: country === "UK" ? "GB" : country!,
    own,
    part,
  };
}

/** What is known about a country's or region's holidays, if anything is. */
export function holidayCalendar(code: string): HolidayCalendarV1 | undefined {
  const found = find(code);
  if (!found) return undefined;
  const { country, countryCode, own, part } = found;
  const rules = `${country.rules};${own?.rules ?? ""}`;
  const cautions = [
    ...(country.regional && !own
      ? [
          `only the holidays of ${country.name} as a whole are in the calendar, so add any for the region`,
        ]
      : []),
    ...(/(?:^|;)[I]/u.test(rules)
      ? [
          "Islamic holidays follow the moon and can move by a day or two when they are announced",
        ]
      : []),
    ...(rules.includes("diwali|")
      ? ["Diwali is announced each year and can move by a day"]
      : []),
    ...(["CN", "KR", "TW", "TH", "ID", "MY", "VN", "PH"].includes(countryCode)
      ? ["the government announces extra or swapped days each year"]
      : []),
  ];
  return {
    ...(cautions.length
      ? {
          caution: `Check the public holidays for ${own?.name ?? country.name}: ${cautions.join("; ")}.`,
        }
      : {}),
    code: own ? `${countryCode}-${part}` : countryCode,
    name: own?.name ?? country.name,
    workingDays: country.week ?? [1, 2, 3, 4, 5],
  };
}

/**
 * Public holidays, with the day given in place of a weekend one where that is
 * the custom. One-off holidays (a coronation, an election) are not known here.
 */
export function publicHolidays(
  code: string,
  fromYear: number,
  toYear: number,
): readonly HolidayV1[] {
  const found = find(code);
  if (!found) return [];
  const { country, countryCode, own } = found;
  const week = country.week ?? [1, 2, 3, 4, 5];
  const rules = [country.rules, own?.rules ?? ""]
    .join(";")
    .split(";")
    .filter(Boolean)
    .map((rule) => {
      const [, day, length, since, mark, name] =
        /^([^|x@!~]+?)(?:x(\d+))?(?:@(\d+))?([!~]|\+(?=\|))?\|(.*)$/u.exec(
          rule,
        )!;
      return {
        day: day!,
        length: Number(length ?? 1),
        name: name!,
        move:
          mark === "!"
            ? undefined
            : mark === "+"
              ? ("next" as const)
              : mark === "~"
                ? ("sunday" as const)
                : country.move,
        since: Number(since ?? 0),
      };
    });
  const clock = MOON_CLOCK[countryCode] ?? 8;
  const isRest = (day: number, move: Move) =>
    weekdayOf(day) === 0 || (move !== "sunday" && weekdayOf(day) === 6);
  const wanted: { day: number; move: Move; name: string }[] = [];
  for (let year = fromYear; year <= toYear; year += 1)
    for (const { day, length, move, name, since } of rules)
      if (year >= since)
        for (const first of when(day, year, clock))
          for (let extra = 0; extra < length; extra += 1)
            wanted.push({ day: first + extra, move, name });
  const taken = new Set(wanted.map((one) => one.day));
  const days = new Map<number, string>();
  for (const { day, move, name } of wanted.sort((a, b) => a.day - b.day)) {
    let given = day;
    if (move && isRest(day, move)) {
      const step = move === "nearest" && weekdayOf(day) === 6 ? -1 : 1;
      while (isRest(given, move) || taken.has(given)) given += step;
      taken.add(given);
    }
    if (week.includes(weekdayOf(given)) && !days.has(given))
      days.set(given, name);
  }
  if (countryCode === "JP")
    for (const day of taken)
      if (
        taken.has(day + 2) &&
        !isRest(day + 1, "sunday") &&
        !days.has(day + 1)
      )
        if (week.includes(weekdayOf(day + 1)))
          days.set(day + 1, "Citizens' Holiday");
  return [...days]
    .sort(([left], [right]) => left - right)
    .map(([day, name]) => ({ from: day, name, to: day }));
}
