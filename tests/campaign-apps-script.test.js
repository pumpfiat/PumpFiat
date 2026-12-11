import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const script = await readFile(new URL("../opportunities/osof-no-code-referral-campaign/Code.gs", import.meta.url), "utf8");
const headers = [
  "Timestamp", "First Name", "Last Name", "Email", "Gumroad Email",
  "My Referral Code", "Referred By Code",
  "First Sale Verified (Yes/No, default No)", "Reward Paid (Yes/No, default No)"
];

class FakeRange {
  constructor(sheet, row, column, rowCount, columnCount) {
    Object.assign(this, { sheet, row, column, rowCount, columnCount });
  }

  getValues() {
    return Array.from({ length: this.rowCount }, (_, rowOffset) =>
      Array.from({ length: this.columnCount }, (_, columnOffset) =>
        this.sheet.rows[this.row - 1 + rowOffset]?.[this.column - 1 + columnOffset] ?? ""
      )
    );
  }

  setValues(values) {
    values.forEach((row, rowOffset) => {
      const targetRow = this.row - 1 + rowOffset;
      this.sheet.rows[targetRow] ||= [];
      row.forEach((value, columnOffset) => {
        this.sheet.rows[targetRow][this.column - 1 + columnOffset] = value;
      });
    });
    return this;
  }

  setNumberFormat() { return this; }
  setDataValidation() { return this; }
}

class FakeSheet {
  constructor(records = []) {
    this.rows = [headers, ...records];
    this.maxRows = 1000;
  }

  getLastRow() {
    for (let index = this.rows.length - 1; index >= 0; index -= 1) {
      if (this.rows[index]?.some(value => value !== "" && value !== null && value !== undefined)) return index + 1;
    }
    return 0;
  }

  getMaxRows() { return this.maxRows; }
  insertRowsAfter(_after, count) { this.maxRows += count; }
  getRange(row, column, rowCount = 1, columnCount = 1) {
    return new FakeRange(this, row, column, rowCount, columnCount);
  }
}

function createHarness(records = []) {
  const participants = new FakeSheet(records);
  const values = new Map([["PARTICIPANTS_SHEET_ID", "test-sheet"]]);
  let uuid = 0;
  const context = {
    SpreadsheetApp: {
      openById: () => ({ getSheetByName: name => name === "Participants" ? participants : null }),
      newDataValidation: () => ({
        requireValueInList() { return this; },
        setAllowInvalid() { return this; },
        build() { return {}; }
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => values.get(key),
        setProperty: (key, value) => values.set(key, value)
      })
    },
    LockService: {
      getScriptLock: () => ({ waitLock() {}, hasLock: () => true, releaseLock() {} })
    },
    Utilities: { getUuid: () => `00000000-0000-0000-0000-${String(++uuid).padStart(12, "0")}` },
    HtmlService: {
      XFrameOptionsMode: { ALLOWALL: "ALLOWALL" },
      createHtmlOutput: html => ({ html, setXFrameOptionsMode() { return this; } })
    },
    console: { error() {} }
  };
  vm.runInNewContext(script, context);
  return { context, participants };
}

function submit(context, fields) {
  const response = context.doPost({ parameter: fields });
  const match = response.html.match(/window\.top\.postMessage\((.*),"\*"\);/s);
  assert.ok(match, "Apps Script response includes its JSON message");
  return JSON.parse(match[1]);
}

function participant({ email = "referrer@example.com", gumroadEmail = "gumroad@example.com", code = "PF-REFERRER-ABC12345" } = {}) {
  return [new Date(), "Referrer", "Person", email, gumroadEmail, code, "", "No", "No"];
}

test("allows a referrer to register without Gumroad email and returns a server-generated link", () => {
  const { context, participants } = createHarness();
  const result = submit(context, {
    firstName: "Alice", lastName: "Able", email: "alice+tag@example.com", gumroadEmail: "", referredByCode: ""
  });

  assert.equal(result.ok, true);
  assert.match(result.referralCode, /^PF-ALICE-[A-Z0-9]{8}$/);
  assert.equal(result.referralLink, `https://pumpfiat.com/opportunities/osof-no-code-referral-campaign/?ref=${result.referralCode}`);
  assert.equal(participants.rows[1][3], "alice+tag@example.com");
  assert.equal(participants.rows[1][4], "");
  assert.equal(participants.rows[1][7], "No");
  assert.equal(participants.rows[1][8], "No");
});

test("requires Gumroad email for a valid referral and attributes the signup", () => {
  const { context, participants } = createHarness([participant()]);
  const base = { firstName: "New", lastName: "Affiliate", email: "new@example.com", referredByCode: "PF-REFERRER-ABC12345" };

  assert.equal(submit(context, { ...base, gumroadEmail: "" }).code, "GUMROAD_REQUIRED");
  assert.equal(participants.rows.length, 2);
  const result = submit(context, { ...base, gumroadEmail: "new-gumroad@example.com" });
  assert.equal(result.ok, true);
  assert.equal(participants.rows[2][6], "PF-REFERRER-ABC12345");
  assert.equal(participants.rows[2][4], "new-gumroad@example.com");
});

test("identifies invalid referral codes before requiring Gumroad email", () => {
  const { context, participants } = createHarness();
  const result = submit(context, {
    firstName: "New", lastName: "Person", email: "new@example.com", gumroadEmail: "", referredByCode: "PF-UNKNOWN"
  });

  assert.equal(result.code, "BAD_REFERRAL");
  assert.equal(participants.rows.length, 1);
});

test("rejects duplicate email, duplicate Gumroad email, self-referrals, and honeypot submissions", () => {
  const existing = participant();
  const { context, participants } = createHarness([existing]);
  const base = { firstName: "New", lastName: "Person", referredByCode: "" };

  assert.match(submit(context, { ...base, email: existing[3], gumroadEmail: "new1@example.com" }).error, /already registered/);
  assert.match(submit(context, { ...base, email: "new2@example.com", gumroadEmail: existing[4] }).error, /already registered/);
  assert.match(submit(context, {
    ...base, email: "new3@example.com", gumroadEmail: "", referredByCode: existing[5]
  }).error, /Gumroad email/);
  assert.match(submit(context, {
    ...base, email: "new4@example.com", gumroadEmail: existing[3], referredByCode: existing[5]
  }).error, /own referral code/);
  assert.equal(submit(context, {
    ...base, email: "bot@example.com", gumroadEmail: "", website: "spam"
  }).ok, false);
  assert.equal(participants.rows.length, 2);
});
