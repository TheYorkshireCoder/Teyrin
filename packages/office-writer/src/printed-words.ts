/**
 * The words Teyrin prints itself on priced documents and programmes, in the
 * languages asked for most, so they never depend on the model. A request's
 * own labels always win; any other language needs them.
 *
 * Each list follows the order of PRICED_LABELS or PROGRAMME_LABELS.
 */
const PRICED: Readonly<Record<string, string>> = {
  ar: "عرض سعر|فاتورة|إشعار دائن|أمر شراء|طلب دفعة|جدول الكميات|من|إلى|الرقم|التاريخ|تاريخ الاستحقاق|صالح حتى|المرجع|الرقم الضريبي|م|الوصف|الكمية|الوحدة|السعر|سعر الوحدة|الخصم|الضريبة|المبلغ|قيمة العقد|نسبة الإنجاز|حتى تاريخه|السابق|هذه الفترة|الملخص|المجموع الفرعي|المبلغ المحتجز|المعتمد سابقًا|الإجمالي قبل الضريبة|الإجمالي|المدفوع سابقًا|المبلغ المستحق|بيانات الدفع|ملاحظات|الأسعار شاملة الضريبة|صفحة",
  de: "Angebot|Rechnung|Gutschrift|Bestellung|Abschlagsrechnung|Leistungsverzeichnis|Von|An|Nummer|Datum|Fällig am|Gültig bis|Referenz|Steuernummer|Pos.|Beschreibung|Menge|Einheit|Preis|Einheitspreis|Rabatt|Steuer|Betrag|Auftragswert|Fertiggestellt|Bis heute|Bisher|Dieser Zeitraum|Zusammenfassung|Zwischensumme|Sicherheitseinbehalt|Bisher anerkannt|Nettobetrag|Gesamtbetrag|Bereits bezahlt|Zahlbetrag|Zahlungsangaben|Hinweise|Preise inklusive Steuer|Seite",
  es: "Presupuesto|Factura|Nota de crédito|Orden de compra|Solicitud de pago|Mediciones y presupuesto|De|Para|Número|Fecha|Fecha de vencimiento|Válido hasta|Referencia|Número fiscal|Ref.|Descripción|Cantidad|Unidad|Precio|Precio unitario|Descuento|Impuesto|Importe|Valor del contrato|Completado|Hasta la fecha|Anterior|Este periodo|Resumen|Subtotal|Retención de garantía|Certificado anteriormente|Total neto|Total|Ya pagado|Importe a pagar|Datos de pago|Notas|Precios con impuestos incluidos|Página",
  fr: "Devis|Facture|Avoir|Bon de commande|Demande de paiement|Détail quantitatif estimatif|De|À|Numéro|Date|Date d'échéance|Valable jusqu'au|Référence|Numéro fiscal|Réf.|Description|Quantité|Unité|Prix|Prix unitaire|Remise|Taxe|Montant|Montant du marché|Avancement|À ce jour|Précédent|Cette période|Récapitulatif|Sous-total|Retenue de garantie|Déjà certifié|Total hors taxes|Total|Déjà payé|Montant à payer|Coordonnées de paiement|Remarques|Prix taxes comprises|Page",
  hi: "कोटेशन|चालान|क्रेडिट नोट|क्रय आदेश|भुगतान हेतु आवेदन|मात्रा सूची|प्रेषक|प्रति|संख्या|दिनांक|देय तिथि|मान्य तिथि|संदर्भ|कर पंजीकरण संख्या|क्रम|विवरण|मात्रा|इकाई|मूल्य|दर|छूट|कर|राशि|अनुबंध मूल्य|पूर्ण|अब तक|पिछला|इस अवधि|सारांश|उप-योग|प्रतिधारण राशि|पूर्व प्रमाणित|कर पूर्व योग|कुल|पहले भुगतान किया गया|देय राशि|भुगतान विवरण|टिप्पणियाँ|मूल्य कर सहित|पृष्ठ",
  id: "Penawaran harga|Faktur|Nota kredit|Pesanan pembelian|Permohonan pembayaran|Daftar kuantitas dan harga|Dari|Kepada|Nomor|Tanggal|Jatuh tempo|Berlaku sampai|Referensi|Nomor pajak|Ref.|Uraian|Kuantitas|Satuan|Harga|Harga satuan|Diskon|Pajak|Jumlah|Nilai kontrak|Selesai|Sampai saat ini|Sebelumnya|Periode ini|Ringkasan|Subtotal|Retensi|Sudah disetujui sebelumnya|Total sebelum pajak|Total|Sudah dibayar|Jumlah yang harus dibayar|Rincian pembayaran|Catatan|Harga termasuk pajak|Halaman",
  it: "Preventivo|Fattura|Nota di credito|Ordine d'acquisto|Richiesta di pagamento|Computo metrico estimativo|Da|A|Numero|Data|Scadenza|Valido fino al|Riferimento|Partita IVA / codice fiscale|Rif.|Descrizione|Quantità|Unità|Prezzo|Prezzo unitario|Sconto|Imposta|Importo|Valore del contratto|Completato|Ad oggi|Precedente|Questo periodo|Riepilogo|Subtotale|Ritenuta a garanzia|Già certificato|Totale imponibile|Totale|Già pagato|Importo da pagare|Dati per il pagamento|Note|Prezzi comprensivi di imposte|Pagina",
  ja: "見積書|請求書|赤伝票|発注書|出来高請求書|数量内訳書|発行元|宛先|番号|日付|支払期限|有効期限|参照|税務登録番号|項番|内容|数量|単位|価格|単価|値引き|税|金額|契約金額|出来高|累計|前回まで|今回|集計|小計|保留金|前回までの認定額|税抜合計|合計|支払済み|請求額|振込先|備考|税込価格|ページ",
  ko: "견적서|청구서|대변표|구매 주문서|기성금 청구서|물량 내역서|발신|수신|번호|날짜|지급 기한|유효 기한|참조|사업자 등록번호|순번|내용|수량|단위|가격|단가|할인|세금|금액|계약 금액|완료|누계|이전|이번 기간|요약|소계|유보금|이전 인정액|세전 합계|합계|기지급액|지급할 금액|결제 정보|비고|세금 포함 가격|페이지",
  nl: "Offerte|Factuur|Creditnota|Inkooporder|Termijnfactuur|Hoeveelhedenstaat|Van|Aan|Nummer|Datum|Vervaldatum|Geldig tot|Referentie|Btw-nummer|Ref.|Omschrijving|Aantal|Eenheid|Prijs|Eenheidsprijs|Korting|Belasting|Bedrag|Contractwaarde|Gereed|Tot heden|Vorige|Deze periode|Samenvatting|Subtotaal|Inhouding|Eerder goedgekeurd|Totaal exclusief belasting|Totaal|Al betaald|Te betalen|Betaalgegevens|Opmerkingen|Prijzen inclusief belasting|Pagina",
  pl: "Oferta|Faktura|Nota korygująca|Zamówienie|Wniosek o płatność|Przedmiar robót|Od|Do|Numer|Data|Termin płatności|Ważne do|Odniesienie|Numer identyfikacji podatkowej|Lp.|Opis|Ilość|Jednostka|Cena|Cena jednostkowa|Rabat|Podatek|Kwota|Wartość umowy|Wykonano|Do dnia dzisiejszego|Poprzednio|Ten okres|Podsumowanie|Suma częściowa|Kaucja gwarancyjna|Poprzednio zatwierdzono|Razem netto|Razem|Już zapłacono|Do zapłaty|Dane do płatności|Uwagi|Ceny zawierają podatek|Strona",
  pt: "Orçamento|Fatura|Nota de crédito|Ordem de compra|Pedido de pagamento|Planilha de quantidades|De|Para|Número|Data|Data de vencimento|Válido até|Referência|Número fiscal|Ref.|Descrição|Quantidade|Unidade|Preço|Preço unitário|Desconto|Imposto|Valor|Valor do contrato|Concluído|Até à data|Anterior|Este período|Resumo|Subtotal|Retenção de garantia|Certificado anteriormente|Total sem impostos|Total|Já pago|Valor a pagar|Dados de pagamento|Observações|Preços com impostos incluídos|Página",
  tr: "Teklif|Fatura|Alacak dekontu|Satın alma siparişi|Hakediş|Metraj listesi|Gönderen|Alıcı|Numara|Tarih|Son ödeme tarihi|Geçerlilik tarihi|Referans|Vergi numarası|Sıra|Açıklama|Miktar|Birim|Fiyat|Birim fiyat|İndirim|Vergi|Tutar|Sözleşme bedeli|Tamamlanan|Bugüne kadar|Önceki|Bu dönem|Özet|Ara toplam|Teminat kesintisi|Önceden onaylanan|Vergi hariç toplam|Toplam|Ödenen|Ödenecek tutar|Ödeme bilgileri|Notlar|Fiyatlara vergi dahildir|Sayfa",
  zh: "报价单|发票|贷记单|采购订单|工程进度款申请|工程量清单|发件方|收件方|编号|日期|付款截止日期|有效期至|参考号|税号|序号|说明|数量|单位|价格|单价|折扣|税|金额|合同金额|完成|累计|上期|本期|汇总|小计|质保金|前期已核定|不含税合计|合计|已付|应付金额|付款信息|备注|价格含税|页",
};

const PROGRAMME: Readonly<Record<string, string>> = {
  ar: "الرمز|النشاط|الأيام|البدء|الانتهاء|الفائض الزمني|حرج|له فائض|معلم رئيسي|الموعد النهائي|يبدأ|ينتهي|أيام عمل|أنشطة|النوع|المرحلة|بعد|الحرف|نعم|الافتراضات|المسار الحرج|أوقات العمل|ملاحظات ومصادر|أيام عطلة|طوال الأسبوع|بما في ذلك العطلات|البرنامج الزمني|أساس هذا البرنامج|صفحة",
  de: "ID|Vorgang|Tage|Beginn|Ende|Puffer|Kritisch|Mit Puffer|Meilenstein|Endtermin|Beginnt|Endet|Arbeitstage|Vorgänge|Art|Phase|Nach|Gewerke|Ja|Annahmen|Kritischer Pfad|Arbeitszeit|Hinweise und Quellen|Arbeitsfrei|die ganze Woche|einschließlich Feiertage|Bauzeitenplan|Grundlage dieses Terminplans|Seite",
  es: "ID|Actividad|Días|Inicio|Fin|Holgura|Crítica|Con holgura|Hito|Fecha límite|Comienza|Termina|días laborables|actividades|Tipo|Fase|Después de|Oficios|Sí|Supuestos|Ruta crítica|Horario de trabajo|Notas y fuentes|No laborable|toda la semana|incluidos los festivos|Programa de obra|Base de este programa|Página",
  fr: "ID|Activité|Jours|Début|Fin|Marge|Critique|Avec marge|Jalon|Échéance|Commence|Se termine|jours ouvrés|activités|Type|Phase|Après|Corps de métier|Oui|Hypothèses|Chemin critique|Temps de travail|Notes et sources|Non travaillé|toute la semaine|jours fériés compris|Planning|Base de ce planning|Page",
  hi: "आईडी|गतिविधि|दिन|आरंभ|समाप्ति|फ्लोट|महत्वपूर्ण|फ्लोट सहित|मील का पत्थर|अंतिम तिथि|आरंभ होता है|समाप्त होता है|कार्य दिवस|गतिविधियाँ|प्रकार|चरण|इसके बाद|कार्य दल|हाँ|मान्यताएँ|महत्वपूर्ण पथ|कार्य समय|टिप्पणियाँ और स्रोत|अवकाश|पूरे सप्ताह|छुट्टियों सहित|कार्यक्रम|इस कार्यक्रम का आधार|पृष्ठ",
  id: "ID|Kegiatan|Hari|Mulai|Selesai|Kelonggaran|Kritis|Memiliki kelonggaran|Tonggak|Tenggat|Dimulai|Berakhir|hari kerja|kegiatan|Jenis|Tahap|Setelah|Bidang pekerjaan|Ya|Asumsi|Jalur kritis|Waktu kerja|Catatan dan sumber|Tidak bekerja|sepanjang minggu|termasuk hari libur|Jadwal|Dasar jadwal ini|Halaman",
  it: "ID|Attività|Giorni|Inizio|Fine|Margine|Critica|Con margine|Traguardo|Scadenza|Inizia|Termina|giorni lavorativi|attività|Tipo|Fase|Dopo|Mestieri|Sì|Ipotesi|Percorso critico|Orario di lavoro|Note e fonti|Non lavorativo|tutta la settimana|festivi compresi|Cronoprogramma|Base di questo programma|Pagina",
  ja: "ID|作業|日数|開始|終了|余裕|クリティカル|余裕あり|マイルストーン|期限|開始日|終了日|稼働日|作業|種類|段階|先行作業|職種|はい|前提条件|クリティカルパス|稼働時間|備考と出典|休業日|毎日|休日を含む|工程表|この工程表の根拠|ページ",
  ko: "ID|작업|일수|시작|종료|여유|주공정|여유 있음|마일스톤|기한|시작일|종료일|작업일|작업|유형|단계|선행 작업|공종|예|가정|주공정선|작업 시간|비고 및 출처|휴무일|주 내내|공휴일 포함|공정표|이 공정표의 근거|페이지",
  nl: "ID|Activiteit|Dagen|Begin|Einde|Speling|Kritiek|Met speling|Mijlpaal|Deadline|Begint|Eindigt|werkdagen|activiteiten|Type|Fase|Na|Vakdisciplines|Ja|Aannames|Kritieke pad|Werktijd|Opmerkingen en bronnen|Niet gewerkt|de hele week|inclusief feestdagen|Planning|Basis van deze planning|Pagina",
  pl: "ID|Zadanie|Dni|Początek|Koniec|Zapas|Krytyczne|Z zapasem|Kamień milowy|Termin końcowy|Rozpoczyna się|Kończy się|dni robocze|zadania|Typ|Etap|Po|Branże|Tak|Założenia|Ścieżka krytyczna|Czas pracy|Uwagi i źródła|Dni wolne|cały tydzień|łącznie ze świętami|Harmonogram|Podstawa tego harmonogramu|Strona",
  pt: "ID|Atividade|Dias|Início|Fim|Folga|Crítica|Com folga|Marco|Prazo|Começa|Termina|dias úteis|atividades|Tipo|Fase|Depois de|Especialidades|Sim|Premissas|Caminho crítico|Horário de trabalho|Notas e fontes|Não trabalhado|toda a semana|incluindo feriados|Cronograma|Base deste cronograma|Página",
  tr: "No|Faaliyet|Gün|Başlangıç|Bitiş|Bolluk|Kritik|Bolluğu var|Kilometre taşı|Son tarih|Başlar|Biter|iş günü|faaliyet|Tür|Aşama|Sonra|Ekipler|Evet|Varsayımlar|Kritik yol|Çalışma süresi|Notlar ve kaynaklar|Çalışılmayan günler|tüm hafta|tatiller dahil|İş programı|Bu programın dayanağı|Sayfa",
  zh: "编号|工作|天数|开始|完成|浮动时间|关键|有浮动时间|里程碑|截止日期|开始日期|完成日期|工作日|项工作|类型|阶段|前置工作|工种|是|假设条件|关键路径|工作时间|备注与来源|非工作日|整周|含节假日|进度计划|本进度计划的依据|页",
};

/** Languages whose printed words are built in, besides English. */
export const BUILT_IN_LANGUAGES: readonly string[] = Object.keys(PRICED).sort();

export function printedWords(
  set: "priced" | "programme",
  names: readonly string[],
  language: string | undefined,
): Readonly<Record<string, string>> {
  const [spoken = "", ...rest] = (language ?? "").toLowerCase().split("-");
  // Those who read traditional characters should not be given simplified ones.
  if (spoken === "zh" && rest.some((one) => /^(?:hant|tw|hk|mo)$/u.test(one)))
    return {};
  const words = (set === "priced" ? PRICED : PROGRAMME)[spoken]?.split("|");
  return words
    ? Object.fromEntries(names.map((name, at) => [name, words[at] ?? name]))
    : {};
}
