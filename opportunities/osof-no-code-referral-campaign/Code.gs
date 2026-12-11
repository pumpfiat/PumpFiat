const PARTICIPANTS_HEADERS = [
  "Timestamp",
  "First Name",
  "Last Name",
  "Email",
  "Gumroad Email",
  "My Referral Code",
  "Referred By Code",
  "First Sale Verified (Yes/No, default No)",
  "Reward Paid (Yes/No, default No)"
];

const CAMPAIGN_URL = "https://pumpfiat.com/opportunities/osof-no-code-referral-campaign/";

function setup() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) throw new Error("Open this script from the campaign Google Sheet, then run setup again.");

  let participants = spreadsheet.getSheetByName("Participants");
  if (!participants) {
    const firstSheet = spreadsheet.getSheets()[0];
    if (firstSheet && firstSheet.getLastRow() === 0) {
      firstSheet.setName("Participants");
      participants = firstSheet;
    } else {
      participants = spreadsheet.insertSheet("Participants");
    }
  }

  const existingHeaders = participants.getRange(1, 1, 1, PARTICIPANTS_HEADERS.length).getValues()[0];
  if (existingHeaders.every(value => value === "")) {
    participants.getRange(1, 1, 1, PARTICIPANTS_HEADERS.length).setValues([PARTICIPANTS_HEADERS]);
  } else if (PARTICIPANTS_HEADERS.some((header, index) => existingHeaders[index] !== header)) {
    throw new Error('The "Participants" tab already has different headers. Check it before running setup.');
  }

  participants.setFrozenRows(1);
  participants.getRange("B:G").setNumberFormat("@");
  const yesNo = SpreadsheetApp.newDataValidation()
    .requireValueInList(["No", "Yes"], true)
    .setAllowInvalid(false)
    .build();
  participants.getRange(2, 8, Math.max(1, participants.getMaxRows() - 1), 2).setDataValidation(yesNo);

  let summary = spreadsheet.getSheetByName("Summary");
  if (!summary) summary = spreadsheet.insertSheet("Summary");
  summary.getRange("A1:G1").setValues([[
    "Referrer's Code",
    "Referrer Name",
    "Referrer Email",
    "Verified First Sales",
    "Total Rewards Earned (USD)",
    "Owed Now (USD)",
    "Rewards Paid (USD)"
  ]]);
  summary.getRange("A2").setFormula('=IFERROR(SORT(UNIQUE(FILTER(Participants!G2:G,Participants!G2:G<>""))),"")');
  const summaryRows = 1000;
  if (summary.getMaxRows() < summaryRows + 1) {
    summary.insertRowsAfter(summary.getMaxRows(), summaryRows + 1 - summary.getMaxRows());
  }
  summary.getRange(2, 2, summaryRows, 6).setFormulas(
    Array.from({ length: summaryRows }, (_, index) => {
      const row = index + 2;
      return [
        `=IF(A${row}="","",IFERROR(INDEX(Participants!B:B,MATCH(A${row},Participants!F:F,0))&" "&INDEX(Participants!C:C,MATCH(A${row},Participants!F:F,0)),""))`,
        `=IF(A${row}="","",IFERROR(INDEX(Participants!D:D,MATCH(A${row},Participants!F:F,0)),""))`,
        `=IF(A${row}="","",COUNTIFS(Participants!$G:$G,A${row},Participants!$H:$H,"Yes"))`,
        `=IF(A${row}="","",D${row}*50)`,
        `=IF(A${row}="","",COUNTIFS(Participants!$G:$G,A${row},Participants!$H:$H,"Yes",Participants!$I:$I,"No")*50)`,
        `=IF(A${row}="","",COUNTIFS(Participants!$G:$G,A${row},Participants!$H:$H,"Yes",Participants!$I:$I,"Yes")*50)`
      ];
    })
  );
  summary.setFrozenRows(1);
  summary.getRange("E2:G1001").setNumberFormat("$#,##0.00");
  PropertiesService.getScriptProperties().setProperty("PARTICIPANTS_SHEET_ID", spreadsheet.getId());
}

function doPost(event) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    const fields = event && event.parameter ? event.parameter : {};
    if (String(fields.website || "").trim()) reject_("Registration could not be completed.");
    const firstName = cleanName_(fields.firstName, "First name");
    const lastName = cleanName_(fields.lastName, "Last name");
    const email = normalizeEmail_(fields.email, "Email");
    const referredByCode = String(fields.referredByCode || "").trim().toUpperCase();
    const rawGumroadEmail = String(fields.gumroadEmail || "").trim();
    const gumroadEmail = rawGumroadEmail ? normalizeEmail_(rawGumroadEmail, "Gumroad email") : "";

    const spreadsheetId = PropertiesService.getScriptProperties().getProperty("PARTICIPANTS_SHEET_ID");
    if (!spreadsheetId) throw new Error("The campaign Sheet is not configured. Run setup in Apps Script first.");
    const participants = SpreadsheetApp.openById(spreadsheetId).getSheetByName("Participants");
    if (!participants) throw new Error('The "Participants" tab is missing. Run setup in Apps Script again.');

    const lastRow = participants.getLastRow();
    const records = lastRow > 1
      ? participants.getRange(2, 1, lastRow - 1, PARTICIPANTS_HEADERS.length).getValues()
      : [];

    if (records.some(row => normalizeStoredEmail_(row[3]) === email)) {
      reject_("That email address is already registered.");
    }
    if (gumroadEmail && records.some(row => normalizeStoredEmail_(row[4]) === gumroadEmail)) {
      reject_("That Gumroad email is already registered.");
    }

    let referrer = null;
    if (referredByCode) {
      referrer = records.find(row => String(row[5] || "").trim().toUpperCase() === referredByCode);
      if (!referrer) {
        reject_("That referral code was not found. It has been cleared; submit again to register without a referrer.", "BAD_REFERRAL");
      }
      const referrerEmails = [normalizeStoredEmail_(referrer[3]), normalizeStoredEmail_(referrer[4])].filter(Boolean);
      if (referrerEmails.includes(email) || (gumroadEmail && referrerEmails.includes(gumroadEmail))) {
        reject_("You cannot use your own referral code.");
      }
    }
    if (referredByCode && !gumroadEmail) {
      reject_("Enter your Gumroad email so we can check your sales.", "GUMROAD_REQUIRED");
    }

    const referralCode = createReferralCode_(firstName, records);
    const newRow = Math.max(lastRow + 1, 2);
    if (newRow > participants.getMaxRows()) {
      participants.insertRowsAfter(participants.getMaxRows(), newRow - participants.getMaxRows());
    }
    participants.getRange(newRow, 2, 1, 6).setNumberFormat("@");
    participants.getRange(newRow, 8, 1, 2).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(["No", "Yes"], true).setAllowInvalid(false).build()
    );
    participants.getRange(newRow, 1, 1, PARTICIPANTS_HEADERS.length).setValues([[
      new Date(),
      safeText_(firstName),
      safeText_(lastName),
      email,
      gumroadEmail,
      referralCode,
      referredByCode,
      "No",
      "No"
    ]]);

    return response_({
      ok: true,
      referralCode,
      referralLink: `${CAMPAIGN_URL}?ref=${encodeURIComponent(referralCode)}`
    });
  } catch (error) {
    console.error(error);
    const message = error && error.name === "RegistrationError"
      ? error.message
      : "Registration could not be saved. Please try again later.";
    const code = error && error.name === "RegistrationError" ? error.code : "";
    return response_({ ok: false, code, error: message });
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

function cleanName_(value, label) {
  const name = String(value || "").trim();
  if (!name || name.length > 100) reject_(`${label} is required and must be 100 characters or fewer.`);
  return name;
}

function normalizeEmail_(value, label) {
  const email = String(value || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    reject_(`Enter a valid ${label.toLowerCase()}.`);
  }
  return email;
}

function normalizeStoredEmail_(value) {
  return String(value || "").trim().toLowerCase();
}

function safeText_(value) {
  const text = String(value || "");
  return /^[\t\r ]*[=+\-@]/.test(text) ? `'${text}` : text;
}

function createReferralCode_(firstName, records) {
  const name = firstName.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "MEMBER";
  const existingCodes = new Set(records.map(row => String(row[5] || "").trim().toUpperCase()));
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const random = Utilities.getUuid().replace(/-/g, "").slice(0, 8).toUpperCase();
    const code = `PF-${name}-${random}`;
    if (!existingCodes.has(code)) return code;
  }
  throw new Error("A unique referral code could not be created. Please try again.");
}

function reject_(message, code = "") {
  const error = new Error(message);
  error.name = "RegistrationError";
  error.code = code;
  throw error;
}

function response_(payload) {
  // The iframe receives a JSON object via postMessage, avoiding a cross-origin fetch.
  const json = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return HtmlService.createHtmlOutput(
    `<script>window.top.postMessage(${json},"*");</script><p>Registration response sent. You may close this page.</p>`
  ).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
