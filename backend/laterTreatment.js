/**
 * laterTreatment.js
 *
 * Cases that a later judgment held in the CLA database overruled, in whole or in part.
 *
 * The Reasoning Agent's prompt tells it to check every case for later treatment before relying
 * on it (Step 5A of CLA_Reasoning_Layer_System_Prompt.txt). A search for the case itself does
 * not reveal that it was overruled: the overruling judgment says so, not the overruled one. This
 * list, read from the judgments and headnotes of the database (`record` is the CaseLaws record
 * that says it), puts the warning on the passage itself, whether the passage is the overruled
 * case or only relies on it. It is a safety net and not complete, so the search is still made.
 */

const LATER_TREATMENT = [
  { match: /\bBhaskaran\b[^.]{0,20}\bv\.?s?\.?\s*Sankaran/i, name: 'K Bhaskaran v. Sankaran Vaidhyan Balan', by: 'Dashrath Rupsingh Rathod v. State of Maharashtra (Supreme Court, three Judges, 2014)', overruling: /Dashrath\s+Rupsingh/i, part: 'the place where a complaint under section 138 of the Negotiable Instruments Act may be filed (territorial jurisdiction)', then: 'Jurisdiction has since been dealt with by statute: check section 142(2) and section 142A of the Negotiable Instruments Act.', record: 13454 },
  { match: /Dashrath\s+Rupsingh/i, name: 'Dashrath Rupsingh Rathod v. State of Maharashtra', part: 'territorial jurisdiction for a complaint under section 138', then: 'Parliament dealt with jurisdiction by statute after this judgment: check section 142(2) and section 142A of the Negotiable Instruments Act before stating it as the present position.', record: 13454 },
  { match: /Sadanandan(?:\s+Bhadran)?/i, name: 'Sadanandan Bhadran v. Madhavan Sunil Kumar', by: 'MSR Leathers v. S Palaniappan (Supreme Court, three Judges)', overruling: /M\s*S\s*R\s+Leathers/i, part: 'whether a complaint can rest on a second or later dishonour and notice', record: 12900 },
  { match: /An(?:il|eeta|ila)\s+Hada[^.]{0,12}\bv\.?s?\.?\s*India(?:n)?\s+Acrylic/i, name: 'Anil Hada v. Indian Acrylic Ltd.', by: 'Aneeta Hada v. Godfather Travels & Tours (P.) Ltd. (Supreme Court, three Judges, 2012)', overruling: /Godfather\s+Travels/i, part: 'whether a director can be prosecuted without the company being an accused', record: 12766 },
  { match: /Sheoratan\s+Agarwal/i, name: 'Sheoratan Agarwal v. State of Madhya Pradesh', by: 'Aneeta Hada v. Godfather Travels & Tours (P.) Ltd. (Supreme Court, three Judges, 2012)', overruling: /Godfather\s+Travels/i, part: 'whether officers can be prosecuted without the company being an accused', record: 12766 },
  { match: /Konkan\s+Railway[^.]{0,30}\bv\.?s?\.?\s*(?:M\/s\.?\s*)?Rani\s+Construction/i, name: 'Konkan Railway Corporation Ltd. v. Rani Construction Ltd.', by: 'S B P & Co. v. Patel Engineering Ltd. (Supreme Court, seven Judges, 2005)', overruling: /Patel\s+Engineering/i, part: 'the nature of the power to appoint an arbitrator under section 11 of the Arbitration and Conciliation Act', then: 'Section 11 has been amended since: check its present text.', record: 4318 },
  { match: /V[ae]ll?iappa\s+Textiles?/i, name: 'Assistant Commissioner v. Velliappa Textiles Ltd.', by: 'Standard Chartered Bank v. Directorate of Enforcement (Supreme Court, Constitution Bench, 2005)', overruling: /Standard\s+Chartered\s+Bank/i, part: 'whether a company can be prosecuted for an offence that carries mandatory imprisonment', record: 3248 },
  { match: /Nestle\s+India[^.]{0,12}\bv\.?s?\.?\s*State/i, name: 'Nestle India Ltd. v. State (Delhi High Court)', by: 'Registrar of Companies v. Rajshree Sugar & Chemicals Ltd. (Supreme Court)', overruling: /Rajshree\s+Sugar/i, record: 1861 },
  { match: /Gemini\s+Silk/i, name: 'Gemini Silk Ltd. v. Gemini Overseas Ltd. (Calcutta High Court)', by: 'Madhu Intra Ltd. v. Registrar of Companies (Calcutta High Court, Division Bench)', overruling: /Madhu\s+Intra/i, part: 'stamp duty on an order sanctioning an amalgamation', record: 7043 },
  { match: /Digivision\s+Electronic/i, name: 'Digivision Electronics Ltd. v. Indian Bank', by: 'Transcore v. Union of India (Supreme Court, 2007)', overruling: /\bTranscore\b/i, record: 7414 },
  { match: /Sailaja\s+Kanta/i, name: 'Sailaja Kanta Mitra v. State of West Bengal (Calcutta High Court)', by: 'Manohar Lal v. Vinesh Anand (Supreme Court)', overruling: /Vinesh\s+Anand/i, record: 4944 },
  { match: /\bG\s*\.?\s*A\s*\.?\s*Kanta?h?a?\b[^.]{0,12}\bv\.?s?\.?\s*State/i, name: 'G A Kanta v. State of Karnataka', by: 'Y Krishnamurthy v. Sharanappa (Karnataka High Court)', overruling: /Sharanappa/i, record: 11239 },
  { match: /Narsingh\s+(?:Das\s+)?Tapadia/i, name: 'Narsingh Das Tapadia v. Goverdhan Das Partani', by: 'Yogendra Pratap Singh v. Savitri Pandey (Supreme Court, three Judges, 2014)', overruling: /Yogendra\s+Pratap/i, part: 'whether a complaint filed before the 15-day period ends is valid', record: 13483 },
  { match: /Shailendra\s+Sharma[^.]{0,12}\bv\.?s?\.?\s*Ercon/i, name: 'Shailendra Sharma v. Ercon Composites (NCLAT)', by: 'Rajeev Srivastva v. Ahluwalia Contracts (India) Ltd. (NCLAT, three Members)', overruling: /Ahluwalia\s+Contracts/i, record: 18241 },
  { match: /Aravindh\s+Steel/i, name: 'Indian Overseas Bank v. Sree Aravindh Steel Ltd. (Madras High Court)', by: 'K Arockiyaraj v. Chief Judicial Magistrate (Madras High Court)', overruling: /Arockiyaraj/i, record: 13235 },
  { match: /Modi\s+Korea/i, name: 'Modi Korea Telecommunication Ltd. v. Appcon Consultants', by: 'S B P & Co. v. Patel Engineering Ltd., as held in Hindustan Copper Ltd. v. Monarch Gold Mining Co. Ltd.', overruling: /Monarch\s+Gold/i, part: 'the points on which it is inconsistent with S B P & Co.', record: 12933 },
  { match: /Amrit\s+Lal\s+Chum?n?/i, name: 'Amrit Lal Chum v. Devi Ranjan Jha (Calcutta High Court)', by: 'Baldev Krishna Sahi v. Shipping Corporation of India Ltd. (Supreme Court)', overruling: /Baldev\s+Krishna/i, record: 11373 },
  { match: /Rajendra\s+Sethia/i, name: 'Rajendra Sethia v. Punjab National Bank (Delhi High Court)', by: 'Man Roland Druckimachinen AG v. Multicolour Offset Ltd. (Supreme Court)', overruling: /Multicolou?r\s+Offset/i, record: 2919 },
  { match: /Hardware\s+Exchange/i, name: 'CIT v. Hardware Exchange (Gauhati High Court)', by: 'Attar Singh Gurmukh Singh v. Income-tax Officer (Supreme Court)', overruling: /Attar\s+Singh/i, record: 8572 },
  { match: /Dytron\s*\(India\)/i, name: 'Collector of Customs v. Dytron (India) Ltd. (Calcutta High Court)', by: 'Industrial Development Bank of India v. Superintendent of Central Excise (Supreme Court)', overruling: /Superintendent\s+of\s+Ce/i, record: 18404 },
];

const isCase = (r) => /case/i.test(String((r && r.source_table) || ''));

function sentence(entry) {
  const parts = [];
  if (entry.by) parts.push(`${entry.name} was overruled${entry.part ? ` on ${entry.part}` : ''} by ${entry.by}.`);
  if (entry.then) parts.push(entry.then);
  return parts.join(' ');
}

/** The "Later treatment" line of a passage, or '' when the list knows none. */
function laterTreatmentOf(r) {
  if (!r) return '';
  const title = String(r.doc_title || '').replace(/\s+/g, ' ');
  const text = String(r.chunk_text || r.content || r.text || '').replace(/\s+/g, ' ');
  const notes = [];
  for (const entry of LATER_TREATMENT) {
    // The overruling judgment necessarily names the case it overrules.
    if (entry.overruling && entry.overruling.test(title)) continue;
    if (isCase(r) && entry.match.test(title)) notes.push(`${sentence(entry)} Do not rely on it for that point.`);
    else if (entry.by && !entry.overruling.test(text) && entry.match.test(text)) notes.push(`This passage refers to a case that no longer holds: ${sentence(entry)}`);
  }
  return notes.slice(0, 3).join(' ');
}

module.exports = { laterTreatmentOf, LATER_TREATMENT };
