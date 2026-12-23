/**
 * WashUp Push: sends shift task alerts to staff phones through Firebase Cloud Messaging,
 * even when the staff portal is closed. Runs on its own every 5 minutes.
 *
 * This is a SEPARATE Apps Script project from the one inside the WashUpSurvey sheet,
 * so nothing in your existing script changes. No passwords or private keys are stored here:
 * it sends as your own Google account.
 *
 * Fill in the two values below, then follow the setup steps you were given.
 */
var PUSH_SHEET_ID = '1mQkPa1u50qARERe23VWHqhv1EOZeCra-2dhZDlyCR6Y'; // WashUpSurvey sheet
var PUSH_FIREBASE_PROJECT_ID = 'PASTE-YOUR-FIREBASE-PROJECT-ID';
var PUSH_PORTAL_URL = 'https://washupx.github.io/washup-survey/staff.html';

var PUSH_TZ = 'America/Chicago';
var PUSH_REMIND_BEFORE_MIN = 10;
var PUSH_LATE_AFTER_MIN = 15;

function sendTaskAlerts() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    var ss = SpreadsheetApp.openById(PUSH_SHEET_ID);
    var now = new Date();
    var today = Utilities.formatDate(now, PUSH_TZ, 'yyyy-MM-dd');
    var shifts = pushRows_(ss, 'Shifts'), tasks = pushRows_(ss, 'TaskLog'), tokens = pushRows_(ss, 'PushTokens');
    if (!tasks.length || !tokens.length) return;

    var onShift = {};
    shifts.forEach(function (s) { if (pushDay_(s.Date) === today && !s.ClockOut) onShift[String(s.Username).toLowerCase()] = true; });
    var tokensByUser = {};
    tokens.forEach(function (t) {
      var u = String(t.Username).toLowerCase();
      (tokensByUser[u] = tokensByUser[u] || []).push(t);
    });

    var props = PropertiesService.getScriptProperties();
    var sent = props.getProperties();
    var badTokens = {};

    tasks.forEach(function (t) {
      if (pushDay_(t.Date) !== today || t.Status === 'Done') return;
      var who = String(t.AssignedTo || '').toLowerCase();
      if (!who || !onShift[who] || !tokensByUser[who]) return;
      var due = new Date(t.DueAt);
      var mins = (due - now) / 60000;
      var dueText = Utilities.formatDate(due, PUSH_TZ, 'h:mm a');
      var kind = '', title = '', body = '';
      if (mins <= PUSH_REMIND_BEFORE_MIN && mins > 0) {
        kind = 'soon'; title = 'Coming up at ' + dueText; body = t.Title;
      } else if (-mins >= PUSH_LATE_AFTER_MIN && -mins < 180) {
        kind = 'late'; title = 'Task overdue'; body = t.Title + ' (was due ' + dueText + ')';
      }
      if (!kind) return;
      var sentKey = 'p|' + today + '|' + t.Key + '|' + kind + '|' + who;
      if (sent[sentKey]) return;
      if (kind === 'late') props.setProperty('p|' + today + '|' + t.Key + '|soon|' + who, '1');
      tokensByUser[who].forEach(function (tok) {
        var res = pushSend_(tok.Token, title, body, who + '|' + t.Key + '|' + kind);
        if (res === 'gone') badTokens[tok.Token] = true;
      });
      props.setProperty(sentKey, '1');
    });

    pushRemoveTokens_(ss, badTokens);
    pushCleanup_(props, today);
  } finally {
    lock.releaseLock();
  }
}

function pushSend_(token, title, body, tag) {
  var url = 'https://fcm.googleapis.com/v1/projects/' + PUSH_FIREBASE_PROJECT_ID + '/messages:send';
  var payload = {
    message: {
      token: token,
      webpush: {
        headers: { Urgency: 'high', TTL: '1800' },
        data: { title: title, body: body, tag: tag, link: PUSH_PORTAL_URL },
        fcm_options: { link: PUSH_PORTAL_URL }
      }
    }
  };
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code === 200) return 'ok';
  var text = res.getContentText();
  if (code === 404 || /UNREGISTERED|INVALID_ARGUMENT.*registration/i.test(text)) return 'gone';
  console.warn('Push failed (' + code + '): ' + text.slice(0, 300));
  return 'error';
}

// Run this once by hand after setup to check that sending works. It sends to every phone in PushTokens.
function sendTestAlert() {
  var tokens = pushRows_(SpreadsheetApp.openById(PUSH_SHEET_ID), 'PushTokens');
  if (!tokens.length) { console.log('No phones have turned on alerts yet.'); return; }
  tokens.forEach(function (t) {
    console.log(t.Username + ': ' + pushSend_(t.Token, 'WashUp test alert', 'Phone alerts are working.', 'test'));
  });
}

function pushRows_(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  var values = sh.getDataRange().getValues();
  var head = values.shift();
  return values.map(function (v, i) {
    var o = { _row: i + 2 };
    head.forEach(function (h, j) { o[h] = v[j]; });
    return o;
  });
}

function pushDay_(val) {
  return val instanceof Date ? Utilities.formatDate(val, PUSH_TZ, 'yyyy-MM-dd') : String(val);
}

function pushRemoveTokens_(ss, bad) {
  if (!Object.keys(bad).length) return;
  var sh = ss.getSheetByName('PushTokens');
  var rows = pushRows_(ss, 'PushTokens').filter(function (r) { return bad[r.Token]; })
    .map(function (r) { return r._row; }).sort(function (a, b) { return b - a; });
  rows.forEach(function (n) { sh.deleteRow(n); });
}

function pushCleanup_(props, today) {
  var all = props.getProperties();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('p|') === 0 && k.slice(2, 12) !== today) props.deleteProperty(k);
  });
}
