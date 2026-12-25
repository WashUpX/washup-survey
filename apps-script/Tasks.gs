/**
 * WashUp Express — Shift tasks, clock in / clock out, Staff <-> Manager messaging,
 * and Work Tickets (with Google Drive photo/file attachments).
 *
 * HOW TO UPDATE IN APPS SCRIPT:
 *   1. In your existing Code.gs, make sure "function doPost(e) {" is renamed to
 *      "function doPostCore(e) {" (already done if you installed Tasks.gs before).
 *   2. Replace your Tasks.gs script file with this whole file. Save.
 *   3. Deploy > Manage deployments > pencil (Edit) > Version: New version > Deploy.
 *      (Google will ask once to authorize Drive access so ticket photos/files can be saved.)
 */

var WU_TZ = 'America/Chicago';
var WU_SESSION_HOURS = 16;          // how long a portal sign-in can use shift/comm tools
var WU_ON_TIME_GRACE_MIN = 30;      // a task done within 30 min of its due time counts as on time
var WU_TICKET_FOLDER = 'WashUp Work Ticket Attachments';

var WU_TABS = {
  Shifts:     ['ShiftId', 'Date', 'Username', 'Name', 'ClockIn', 'ClockOut', 'Hours'],
  TaskList:   ['TaskId', 'Title', 'Times', 'Active'],
  TaskLog:    ['Key', 'Date', 'TaskId', 'Title', 'DueAt', 'AssignedTo', 'AssignedName', 'Status',
               'CompletedBy', 'CompletedAt', 'OnTime', 'ManualAssign'],
  PushTokens: ['Username', 'Token', 'UpdatedAt'],
  Messages:   ['MsgId', 'CreatedAt', 'FromUser', 'FromName', 'FromRole', 'ToUser', 'ToName', 'Body'],
  Tickets:    ['TicketId', 'CreatedAt', 'CreatedBy', 'CreatedByName', 'Title', 'Category', 'Priority',
               'Description', 'Status', 'Attachments', 'CompletedBy', 'CompletedAt', 'ResolutionNotes', 'UpdatedAt'],
  Schedule:   ['SchedId', 'Date', 'Username', 'Name', 'StartTime', 'EndTime', 'SchedHours', 'Station', 'Notes', 'UpdatedBy', 'UpdatedAt'],
  Commissions:['CommId', 'Date', 'Username', 'Name', 'Category', 'Count', 'Amount', 'Notes', 'LoggedBy', 'UpdatedAt']
};

var WU_STARTER_TASKS = [
  ['T1', 'Opening: turn on equipment and check chemical levels', '7:00'],
  ['T2', 'Opening: set out signs and check the vacuum area', '7:15'],
  ['T3', 'Empty trash cans at the vacuums and pay lanes', '9:00, 11:00, 13:00, 15:00, 17:00, 19:00'],
  ['T4', 'Clean vacuum hoses and nozzles', '10:00, 14:00, 18:00'],
  ['T5', 'Restock towels', '10:00, 16:00'],
  ['T6', 'Restock chemicals and air fresheners', '12:00'],
  ['T7', 'Wipe down pay station and kiosk screens', '9:30, 15:30'],
  ['T8', 'Sweep the entrance and tunnel exit', '12:30, 18:30'],
  ['T9', 'Closing: wash towels, clean tunnel floor, shut down equipment', '19:45']
];

var WU_TEXT_COLS = {
  ShiftId: 1, Date: 1, Username: 1, TaskId: 1, Times: 1, Key: 1, AssignedTo: 1, Token: 1,
  MsgId: 1, FromUser: 1, ToUser: 1, TicketId: 1, CreatedBy: 1,
  SchedId: 1, StartTime: 1, EndTime: 1, CommId: 1
};

var WU_TASK_ACTIONS = {
  myShift: 1, clockIn: 1, clockOut: 1, completeTask: 1, undoTask: 1,
  taskManager: 1, reassignTask: 1, saveTaskList: 1, registerPush: 1
};

var WU_COMM_ACTIONS = {
  getMessages: 1, sendMessage: 1, markMessagesRead: 1,
  getTickets: 1, createTicket: 1, updateTicket: 1,
  getSchedule: 1, saveSchedule: 1, deleteSchedule: 1, copyScheduleWeek: 1,
  saveCommission: 1, deleteCommission: 1, saveShiftHours: 1
};

/* ------------------------------------------------------------------ */
/* Web app entry: wraps your existing doPost (renamed to doPostCore).  */
/* ------------------------------------------------------------------ */
function doPost(e) {
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { body = {}; }

  if (WU_TASK_ACTIONS[body.action]) {
    return wuJson_(wuHandleTaskAction_(body));
  }
  if (WU_COMM_ACTIONS[body.action]) {
    return wuJson_(wuHandleCommAction_(body));
  }

  var out = doPostCore(e);

  // Remember who each portal sign-in belongs to, so shift & comm tools know who is asking.
  try {
    if (body.action === 'login') {
      var res = JSON.parse(out.getContent());
      if (res && res.ok && res.token && res.user) wuRememberSession_(res.token, res.user);
    } else if (body.action === 'logout' && body.token) {
      PropertiesService.getScriptProperties().deleteProperty('wus_' + body.token);
    }
  } catch (err) { /* never block the normal portal */ }
  return out;
}

function wuJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function wuRememberSession_(token, user) {
  var props = PropertiesService.getScriptProperties();
  props.setProperty('wus_' + token, JSON.stringify({
    username: String(user.username || '').toLowerCase(),
    name: user.name || user.username,
    role: user.role === 'admin' ? 'admin' : 'staff',
    exp: Date.now() + WU_SESSION_HOURS * 3600 * 1000
  }));
  if (Math.random() < 0.1) {
    var all = props.getProperties(), now = Date.now();
    Object.keys(all).forEach(function (k) {
      if (k.indexOf('wus_') !== 0) return;
      try { if (JSON.parse(all[k]).exp < now) props.deleteProperty(k); } catch (e2) { props.deleteProperty(k); }
    });
  }
}

function wuSessionUser_(token) {
  if (!token) return null;
  var raw = PropertiesService.getScriptProperties().getProperty('wus_' + token);
  if (!raw) return null;
  try {
    var s = JSON.parse(raw);
    if (s.exp < Date.now()) return null;
    return s;
  } catch (e) { return null; }
}

/* ------------------------------------------------------------------ */
/* Messaging & Work Tickets                                            */
/* ------------------------------------------------------------------ */
function wuHandleCommAction_(body) {
  var user = wuSessionUser_(body.token);
  if (!user) return { ok: false, error: 'Unauthorized: please sign in again.' };

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var db = wuOpen_();
    var now = new Date();

    switch (body.action) {
      case 'getMessages':
        return wuGetMessages_(db, user, now);
      case 'sendMessage':
        return wuSendMessage_(db, user, body, now);
      case 'markMessagesRead':
        PropertiesService.getScriptProperties().setProperty('wumr_' + user.username, now.toISOString());
        return { ok: true, lastReadAt: now.toISOString() };
      case 'getTickets':
        return wuGetTickets_(db, now);
      case 'createTicket':
        return wuCreateTicket_(db, user, body, now);
      case 'updateTicket':
        return wuUpdateTicket_(db, user, body, now);
      case 'getSchedule':
        return wuGetSchedule_(db, user, body, now);
      case 'saveSchedule':
        return wuSaveSchedule_(db, user, body, now);
      case 'deleteSchedule':
        return wuDeleteSchedule_(db, user, body, now);
      case 'copyScheduleWeek':
        return wuCopyScheduleWeek_(db, user, body, now);
      case 'saveCommission':
        return wuSaveCommission_(db, user, body, now);
      case 'deleteCommission':
        return wuDeleteCommission_(db, user, body, now);
      case 'saveShiftHours':
        return wuSaveShiftHours_(db, user, body, now);
      default:
        return { ok: false, error: 'Unknown action.' };
    }
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'Server error.' };
  } finally {
    lock.releaseLock();
  }
}

function wuGetDirectory_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('Users');
  if (!sh || sh.getLastRow() < 2) return [];
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues();
  return rows
    .filter(function (r) { return String(r[0] || '').trim() !== ''; })
    .map(function (r) {
      return {
        username: String(r[0] || '').trim().toLowerCase(),
        name: String(r[1] || r[0] || '').trim(),
        role: String(r[2] || 'staff').trim().toLowerCase() === 'admin' ? 'admin' : 'staff'
      };
    });
}

function wuIso_(val) {
  if (!val) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function wuGetMessages_(db, user, now) {
  var dir = wuGetDirectory_();
  var lastReadAt = PropertiesService.getScriptProperties().getProperty('wumr_' + user.username) || '';
  var rows = db.Messages.rows();
  var visible = rows.filter(function (m) {
    var from = String(m.FromUser || '').toLowerCase();
    var to = String(m.ToUser || '').toLowerCase();
    if (to === 'all') return true;
    if (to === 'managers') return user.role === 'admin' || from === user.username;
    return from === user.username || to === user.username;
  });

  var slice = visible.slice(-200).map(function (m) {
    return {
      msgId: String(m.MsgId || ''),
      createdAt: wuIso_(m.CreatedAt),
      fromUser: String(m.FromUser || '').toLowerCase(),
      fromName: String(m.FromName || m.FromUser || ''),
      fromRole: String(m.FromRole || 'staff'),
      toUser: String(m.ToUser || 'all').toLowerCase(),
      toName: String(m.ToName || ''),
      body: String(m.Body || '')
    };
  });

  var unreadCount = 0;
  slice.forEach(function (m) {
    if (m.fromUser === user.username) return;
    if (!lastReadAt || m.createdAt > lastReadAt) unreadCount += 1;
  });

  return {
    ok: true,
    serverTime: now.toISOString(),
    messages: slice,
    directory: dir,
    unreadCount: unreadCount,
    lastReadAt: lastReadAt
  };
}

function wuSendMessage_(db, user, body, now) {
  var text = String(body.body || '').trim().slice(0, 1200);
  if (!text) return { ok: false, error: 'Message cannot be empty.' };

  var toUser = String(body.toUser || 'all').trim().toLowerCase();
  var dir = wuGetDirectory_();
  var toName = 'Team Chat (Everyone)';
  if (toUser === 'managers') {
    toName = 'Managers & Supervisors';
  } else if (toUser !== 'all') {
    var target = dir.filter(function (u) { return u.username === toUser; })[0];
    if (!target) return { ok: false, error: 'Recipient not found.' };
    toName = target.name;
  }

  var msgId = 'MSG-' + Utilities.getUuid().slice(0, 8).toUpperCase();
  var iso = now.toISOString();
  db.Messages.append([msgId, iso, user.username, user.name, user.role, toUser, toName, text]);
  PropertiesService.getScriptProperties().setProperty('wumr_' + user.username, iso);
  return wuGetMessages_(db, user, now);
}

function authorizeDrive() {
  return wuTicketFolder_().getName();
}

function wuTicketFolder_() {
  var it = DriveApp.getFoldersByName(WU_TICKET_FOLDER);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(WU_TICKET_FOLDER);
}

function wuUploadTicketAttachment_(folder, att) {
  var b64 = String(att && att.base64 || '');
  if (!b64) return null;
  var rawName = String(att.name || 'attachment').replace(/[^\w.\- ()]/g, '_').slice(0, 80);
  var mime = String(att.mimeType || 'application/octet-stream');
  var bytes = Utilities.base64Decode(b64);
  if (bytes.length > 6 * 1024 * 1024) {
    throw new Error('Attachment "' + rawName + '" exceeds 6 MB limit.');
  }
  var blob = Utilities.newBlob(bytes, mime, rawName);
  var file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  var fid = file.getId();
  return {
    name: rawName,
    mimeType: mime,
    size: bytes.length,
    fileId: fid,
    url: 'https://drive.google.com/file/d/' + fid + '/view',
    thumbUrl: mime.indexOf('image/') === 0 ? ('https://drive.google.com/thumbnail?id=' + fid + '&sz=w1000') : ''
  };
}

function wuGetTickets_(db, now) {
  var dir = wuGetDirectory_();
  var tickets = db.Tickets.rows().map(function (t) {
    var atts = [];
    try { atts = t.Attachments ? JSON.parse(String(t.Attachments)) : []; } catch (_) { atts = []; }
    return {
      ticketId: String(t.TicketId || ''),
      createdAt: wuIso_(t.CreatedAt),
      createdBy: String(t.CreatedBy || '').toLowerCase(),
      createdByName: String(t.CreatedByName || t.CreatedBy || ''),
      title: String(t.Title || ''),
      category: String(t.Category || 'Other'),
      priority: String(t.Priority || 'Normal'),
      description: String(t.Description || ''),
      status: String(t.Status || 'Open'),
      attachments: Array.isArray(atts) ? atts : [],
      completedBy: String(t.CompletedBy || ''),
      completedAt: wuIso_(t.CompletedAt),
      resolutionNotes: String(t.ResolutionNotes || ''),
      updatedAt: wuIso_(t.UpdatedAt)
    };
  }).reverse();

  return {
    ok: true,
    serverTime: now.toISOString(),
    tickets: tickets,
    directory: dir
  };
}

function wuCreateTicket_(db, user, body, now) {
  var title = String(body.title || '').trim().slice(0, 160);
  if (!title) return { ok: false, error: 'Ticket title is required.' };
  var category = String(body.category || 'Other').trim().slice(0, 60);
  var priority = ['Low', 'Normal', 'High', 'Urgent'].indexOf(body.priority) >= 0 ? body.priority : 'Normal';
  var desc = String(body.description || '').trim().slice(0, 2000);
  var rawAtts = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];

  var savedAtts = [];
  if (rawAtts.length) {
    var folder;
    try {
      folder = wuTicketFolder_();
    } catch (driveErr) {
      return {
        ok: false,
        error: 'Google Drive permission needed for attachments. Open Apps Script and redeploy to approve Drive access (' + driveErr.message + ').'
      };
    }
    for (var i = 0; i < rawAtts.length; i++) {
      var uploaded = wuUploadTicketAttachment_(folder, rawAtts[i]);
      if (uploaded) savedAtts.push(uploaded);
    }
  }

  var ticketId = 'TIX-' + Utilities.getUuid().slice(0, 6).toUpperCase();
  var iso = now.toISOString();
  db.Tickets.append([
    ticketId, iso, user.username, user.name, title, category, priority, desc,
    'Open', JSON.stringify(savedAtts), '', '', '', iso
  ]);
  return wuGetTickets_(db, now);
}

function wuUpdateTicket_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can update ticket status.' };
  var targetId = String(body.ticketId || '').trim().toUpperCase();
  var row = db.Tickets.find(function (t) { return String(t.TicketId || '').toUpperCase() === targetId; });
  if (!row) return { ok: false, error: 'Ticket not found.' };

  var status = ['Open', 'In Progress', 'Completed'].indexOf(body.status) >= 0 ? body.status : String(row.Status || 'Open');
  var iso = now.toISOString();
  var completedBy = status === 'Completed' ? String(body.completedBy || user.name).trim().slice(0, 80) : '';
  var completedAt = status === 'Completed' ? (row.CompletedAt ? wuIso_(row.CompletedAt) : iso) : '';
  var notes = body.resolutionNotes !== undefined ? String(body.resolutionNotes || '').trim().slice(0, 1000) : String(row.ResolutionNotes || '');

  db.Tickets.update(row._row, {
    Status: status,
    CompletedBy: completedBy,
    CompletedAt: completedAt,
    ResolutionNotes: notes,
    UpdatedAt: iso
  });
  return wuGetTickets_(db, now);
}

/* ------------------------------------------------------------------ */
/* Schedule, Daily Worked Hours & Commissions                          */
/* ------------------------------------------------------------------ */
function wuWeekBounds_(weekStartStr, now) {
  var startStr = /^\d{4}-\d{2}-\d{2}$/.test(String(weekStartStr || '')) ? String(weekStartStr) : '';
  if (!startStr) {
    var todayStr = Utilities.formatDate(now, WU_TZ, 'yyyy-MM-dd');
    var p = todayStr.split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    d.setUTCDate(d.getUTCDate() - d.getUTCDay()); // Sunday
    startStr = d.toISOString().slice(0, 10);
  }
  var sp = startStr.split('-').map(Number);
  var endD = new Date(Date.UTC(sp[0], sp[1] - 1, sp[2] + 6));
  return {
    weekStart: startStr,
    weekEnd: endD.toISOString().slice(0, 10),
    today: Utilities.formatDate(now, WU_TZ, 'yyyy-MM-dd')
  };
}

function wuCalcSchedHours_(startHm, endHm) {
  var a = String(startHm || '').match(/^(\d{1,2}):(\d{2})$/);
  var b = String(endHm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!a || !b) return 0;
  var m1 = Number(a[1]) * 60 + Number(a[2]);
  var m2 = Number(b[1]) * 60 + Number(b[2]);
  var diff = m2 - m1;
  if (diff <= 0) diff += 24 * 60;
  return Math.round((diff / 60) * 100) / 100;
}

function wuPadHm_(hm) {
  var m = String(hm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return '';
  return ('0' + Number(m[1])).slice(-2) + ':' + m[2];
}

function wuGetSchedule_(db, user, body, now) {
  var dir = wuGetDirectory_();
  var bounds = wuWeekBounds_(body.weekStart, now);
  var ws = bounds.weekStart, we = bounds.weekEnd;
  var isAdmin = user.role === 'admin';

  var schedules = db.Schedule.rows().filter(function (r) {
    return r.Date >= ws && r.Date <= we;
  }).map(function (r) {
    return {
      schedId: String(r.SchedId || ''),
      date: String(r.Date || ''),
      username: String(r.Username || '').toLowerCase(),
      name: String(r.Name || r.Username || ''),
      startTime: String(r.StartTime || ''),
      endTime: String(r.EndTime || ''),
      schedHours: Number(r.SchedHours) || wuCalcSchedHours_(r.StartTime, r.EndTime),
      station: String(r.Station || ''),
      notes: String(r.Notes || ''),
      updatedBy: String(r.UpdatedBy || ''),
      updatedAt: wuIso_(r.UpdatedAt)
    };
  }).sort(function (a, b) {
    return (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.startTime < b.startTime ? -1 : 1));
  });

  var shifts = db.Shifts.rows().filter(function (s) {
    if (s.Date < ws || s.Date > we) return false;
    return isAdmin || s.Username === user.username;
  }).map(function (s) {
    var hrs = Number(s.Hours);
    if (!hrs && s.ClockIn && !s.ClockOut) {
      hrs = Math.round(Math.max(0, (now - new Date(s.ClockIn)) / 36e5) * 100) / 100;
    }
    return {
      shiftId: String(s.ShiftId || ''),
      date: String(s.Date || ''),
      username: String(s.Username || '').toLowerCase(),
      name: String(s.Name || s.Username || ''),
      clockIn: wuIso_(s.ClockIn),
      clockOut: wuIso_(s.ClockOut),
      hours: hrs || 0,
      live: !s.ClockOut
    };
  });

  var commissions = db.Commissions.rows().filter(function (c) {
    if (c.Date < ws || c.Date > we) return false;
    return isAdmin || c.Username === user.username;
  }).map(function (c) {
    return {
      commId: String(c.CommId || ''),
      date: String(c.Date || ''),
      username: String(c.Username || '').toLowerCase(),
      name: String(c.Name || c.Username || ''),
      category: String(c.Category || 'Other'),
      count: Number(c.Count) || 0,
      amount: Math.round((Number(c.Amount) || 0) * 100) / 100,
      notes: String(c.Notes || ''),
      loggedBy: String(c.LoggedBy || ''),
      updatedAt: wuIso_(c.UpdatedAt)
    };
  }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });

  return {
    ok: true,
    serverTime: now.toISOString(),
    weekStart: ws,
    weekEnd: we,
    today: bounds.today,
    directory: dir,
    schedules: schedules,
    shifts: shifts,
    commissions: commissions
  };
}

function wuSaveSchedule_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can edit the schedule.' };
  var date = String(body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'Valid date (YYYY-MM-DD) is required.' };
  var username = String(body.username || '').trim().toLowerCase();
  var dir = wuGetDirectory_();
  var emp = dir.filter(function (u) { return u.username === username; })[0];
  if (!emp) return { ok: false, error: 'Select a valid employee.' };

  var startTime = wuPadHm_(body.startTime);
  var endTime = wuPadHm_(body.endTime);
  if (!startTime || !endTime) return { ok: false, error: 'Valid start and end times are required.' };
  var schedHours = wuCalcSchedHours_(startTime, endTime);
  var station = String(body.station || '').trim().slice(0, 60);
  var notes = String(body.notes || '').trim().slice(0, 300);
  var iso = now.toISOString();

  var targetId = String(body.schedId || '').trim().toUpperCase();
  if (targetId) {
    var existing = db.Schedule.find(function (r) { return String(r.SchedId || '').toUpperCase() === targetId; });
    if (!existing) return { ok: false, error: 'Schedule entry not found.' };
    db.Schedule.update(existing._row, {
      Date: date, Username: emp.username, Name: emp.name,
      StartTime: startTime, EndTime: endTime, SchedHours: schedHours,
      Station: station, Notes: notes, UpdatedBy: user.name, UpdatedAt: iso
    });
  } else {
    var schedId = 'SCH-' + Utilities.getUuid().slice(0, 6).toUpperCase();
    db.Schedule.append([schedId, date, emp.username, emp.name, startTime, endTime, schedHours, station, notes, user.name, iso]);
  }
  return wuGetSchedule_(db, user, { weekStart: body.weekStart }, now);
}

function wuDeleteSchedule_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can edit the schedule.' };
  var targetId = String(body.schedId || '').trim().toUpperCase();
  var existing = db.Schedule.find(function (r) { return String(r.SchedId || '').toUpperCase() === targetId; });
  if (!existing) return { ok: false, error: 'Schedule entry not found.' };
  db.Schedule.deleteRow(existing._row);
  return wuGetSchedule_(db, user, { weekStart: body.weekStart }, now);
}

function wuCopyScheduleWeek_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can edit the schedule.' };
  var targetBounds = wuWeekBounds_(body.weekStart, now);
  var tp = targetBounds.weekStart.split('-').map(Number);
  var prevStart = new Date(Date.UTC(tp[0], tp[1] - 1, tp[2] - 7)).toISOString().slice(0, 10);
  var prevEnd = new Date(Date.UTC(tp[0], tp[1] - 1, tp[2] - 1)).toISOString().slice(0, 10);

  var prevRows = db.Schedule.rows().filter(function (r) { return r.Date >= prevStart && r.Date <= prevEnd; });
  if (!prevRows.length) return { ok: false, error: 'No shifts found in the previous week to copy.' };

  var existingKeys = {};
  db.Schedule.rows().forEach(function (r) {
    if (r.Date >= targetBounds.weekStart && r.Date <= targetBounds.weekEnd) {
      existingKeys[r.Date + '|' + r.Username + '|' + r.StartTime] = true;
    }
  });

  var iso = now.toISOString();
  prevRows.forEach(function (r) {
    var rp = String(r.Date).split('-').map(Number);
    var nextDate = new Date(Date.UTC(rp[0], rp[1] - 1, rp[2] + 7)).toISOString().slice(0, 10);
    var key = nextDate + '|' + r.Username + '|' + r.StartTime;
    if (existingKeys[key]) return;
    existingKeys[key] = true;
    var schedId = 'SCH-' + Utilities.getUuid().slice(0, 6).toUpperCase();
    db.Schedule.append([
      schedId, nextDate, r.Username, r.Name, r.StartTime, r.EndTime,
      Number(r.SchedHours) || wuCalcSchedHours_(r.StartTime, r.EndTime),
      r.Station || '', r.Notes || '', user.name, iso
    ]);
  });
  return wuGetSchedule_(db, user, { weekStart: targetBounds.weekStart }, now);
}

function wuSaveCommission_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can edit commissions.' };
  var date = String(body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'Valid date (YYYY-MM-DD) is required.' };
  var username = String(body.username || '').trim().toLowerCase();
  var dir = wuGetDirectory_();
  var emp = dir.filter(function (u) { return u.username === username; })[0];
  if (!emp) return { ok: false, error: 'Select a valid employee.' };

  var category = String(body.category || 'VIP Memberships').trim().slice(0, 60);
  var count = Math.max(0, Number(body.count) || 0);
  var amount = Math.round((Number(body.amount) || 0) * 100) / 100;
  if (amount < 0) return { ok: false, error: 'Commission amount cannot be negative.' };
  var notes = String(body.notes || '').trim().slice(0, 300);
  var iso = now.toISOString();

  var targetId = String(body.commId || '').trim().toUpperCase();
  if (targetId) {
    var existing = db.Commissions.find(function (r) { return String(r.CommId || '').toUpperCase() === targetId; });
    if (!existing) return { ok: false, error: 'Commission entry not found.' };
    db.Commissions.update(existing._row, {
      Date: date, Username: emp.username, Name: emp.name,
      Category: category, Count: count, Amount: amount,
      Notes: notes, LoggedBy: user.name, UpdatedAt: iso
    });
  } else {
    var commId = 'COM-' + Utilities.getUuid().slice(0, 6).toUpperCase();
    db.Commissions.append([commId, date, emp.username, emp.name, category, count, amount, notes, user.name, iso]);
  }
  return wuGetSchedule_(db, user, { weekStart: body.weekStart }, now);
}

function wuDeleteCommission_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can delete commissions.' };
  var targetId = String(body.commId || '').trim().toUpperCase();
  var existing = db.Commissions.find(function (r) { return String(r.CommId || '').toUpperCase() === targetId; });
  if (!existing) return { ok: false, error: 'Commission entry not found.' };
  db.Commissions.deleteRow(existing._row);
  return wuGetSchedule_(db, user, { weekStart: body.weekStart }, now);
}

function wuSaveShiftHours_(db, user, body, now) {
  if (user.role !== 'admin') return { ok: false, error: 'Only managers or supervisors can edit worked hours.' };
  var date = String(body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'Valid date (YYYY-MM-DD) is required.' };
  var username = String(body.username || '').trim().toLowerCase();
  var dir = wuGetDirectory_();
  var emp = dir.filter(function (u) { return u.username === username; })[0];
  if (!emp) return { ok: false, error: 'Select a valid employee.' };

  var startHm = wuPadHm_(body.startTime || '08:00');
  var endHm = wuPadHm_(body.endTime || '');
  var p = date.split('-').map(Number);
  var clockIn = wuLocalDate_(date, Number(startHm.slice(0, 2)), Number(startHm.slice(3)));
  var hours = Number(body.hours);
  var clockOut = '';
  if (endHm) {
    var eh = Number(endHm.slice(0, 2)), em = Number(endHm.slice(3));
    var endDate = date;
    if (eh * 60 + em <= Number(startHm.slice(0, 2)) * 60 + Number(startHm.slice(3))) {
      endDate = new Date(Date.UTC(p[0], p[1] - 1, p[2] + 1)).toISOString().slice(0, 10);
    }
    clockOut = wuLocalDate_(endDate, eh, em);
    if (isNaN(hours) || body.hours === '' || body.hours === undefined) {
      hours = Math.round(((clockOut - clockIn) / 36e5) * 100) / 100;
    }
  }
  hours = Math.max(0, Math.round((Number(hours) || 0) * 100) / 100);

  var targetId = String(body.shiftId || '').trim();
  if (targetId) {
    var existing = db.Shifts.find(function (s) { return String(s.ShiftId || '') === targetId; });
    if (!existing) return { ok: false, error: 'Shift record not found.' };
    db.Shifts.update(existing._row, {
      Date: date, Username: emp.username, Name: emp.name,
      ClockIn: clockIn, ClockOut: clockOut || existing.ClockOut || clockIn, Hours: hours
    });
  } else {
    if (!clockOut) clockOut = new Date(clockIn.getTime() + hours * 36e5);
    db.Shifts.append([Utilities.getUuid().slice(0, 8), date, emp.username, emp.name, clockIn, clockOut, hours]);
  }
  return wuGetSchedule_(db, user, { weekStart: body.weekStart }, now);
}

/* ------------------------------------------------------------------ */
/* Shift & Task Actions                                                */
/* ------------------------------------------------------------------ */
function wuHandleTaskAction_(body) {
  var user = wuSessionUser_(body.token);
  if (!user) return { ok: false, error: 'Unauthorized: please sign in again.' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var db = wuOpen_();
    var now = new Date();
    var today = Utilities.formatDate(now, WU_TZ, 'yyyy-MM-dd');
    wuEnsureToday_(db, today);

    switch (body.action) {
      case 'clockIn':
        if (!wuOpenShift_(db, user.username, today)) {
          db.Shifts.append([Utilities.getUuid().slice(0, 8), today, user.username, user.name, now, '', '']);
          wuAssign_(db, today, now);
        }
        break;
      case 'clockOut':
        var sh = wuOpenShift_(db, user.username, today);
        if (sh) {
          var hours = Math.round((now - new Date(sh.ClockIn)) / 36e5 * 100) / 100;
          db.Shifts.update(sh._row, { ClockOut: now, Hours: hours });
          wuAssign_(db, today, now);
        }
        break;
      case 'completeTask':
      case 'undoTask':
        var t = db.TaskLog.find(function (r) { return r.Key === body.key && r.Date === today; });
        if (!t) return { ok: false, error: 'Task not found.' };
        if (user.role !== 'admin' && t.AssignedTo !== user.username && body.action === 'undoTask') {
          return { ok: false, error: 'Only the person who checked it off or a manager can undo it.' };
        }
        if (body.action === 'completeTask') {
          var onTime = (now - new Date(t.DueAt)) <= WU_ON_TIME_GRACE_MIN * 60000;
          db.TaskLog.update(t._row, { Status: 'Done', CompletedBy: user.name, CompletedAt: now, OnTime: onTime ? 'Yes' : 'No' });
        } else {
          db.TaskLog.update(t._row, { Status: 'Open', CompletedBy: '', CompletedAt: '', OnTime: '' });
        }
        break;
      case 'reassignTask':
        if (user.role !== 'admin') return { ok: false, error: 'Managers only.' };
        var rt = db.TaskLog.find(function (r) { return r.Key === body.key && r.Date === today; });
        if (!rt) return { ok: false, error: 'Task not found.' };
        var who = wuOpenShift_(db, body.username, today);
        db.TaskLog.update(rt._row, {
          AssignedTo: who ? who.Username : '', AssignedName: who ? who.Name : '',
          ManualAssign: who ? 'Yes' : ''
        });
        if (!who) wuAssign_(db, today, now);
        break;
      case 'registerPush':
        var tok = String(body.fcmToken || '').slice(0, 400);
        if (tok) {
          var existing = db.PushTokens.find(function (r) { return r.Token === tok; });
          if (existing) db.PushTokens.update(existing._row, { Username: user.username, UpdatedAt: now });
          else db.PushTokens.append([user.username, tok, now]);
        }
        break;
      case 'saveTaskList':
        if (user.role !== 'admin') return { ok: false, error: 'Managers only.' };
        wuSaveTaskList_(db, body.tasks || []);
        wuEnsureToday_(db, today);
        wuAssign_(db, today, now);
        break;
    }

    if (body.action === 'taskManager') {
      if (user.role !== 'admin') return { ok: false, error: 'Managers only.' };
      return wuManagerView_(db, today, now);
    }
    return wuMyView_(db, user, today, now);
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------------ */
/* Views                                                               */
/* ------------------------------------------------------------------ */
function wuTaskOut_(r, now) {
  var due = new Date(r.DueAt);
  return {
    key: r.Key, taskId: r.TaskId, title: r.Title, dueAt: due.toISOString(),
    assignedTo: r.AssignedTo, assignedName: r.AssignedName, status: r.Status,
    completedBy: r.CompletedBy, completedAt: r.CompletedAt ? new Date(r.CompletedAt).toISOString() : '',
    onTime: r.OnTime, manual: r.ManualAssign === 'Yes',
    overdue: r.Status !== 'Done' && due < now
  };
}

function wuOnShift_(db, today) {
  return db.Shifts.rows().filter(function (s) { return s.Date === today && !s.ClockOut; })
    .map(function (s) { return { username: s.Username, name: s.Name, clockIn: new Date(s.ClockIn).toISOString() }; });
}

function wuMyView_(db, user, today, now) {
  var mine = wuOpenShift_(db, user.username, today);
  var tasks = db.TaskLog.rows().filter(function (r) { return r.Date === today; });
  return {
    ok: true,
    serverTime: now.toISOString(),
    me: { username: user.username, name: user.name, role: user.role },
    clockedIn: !!mine,
    clockInAt: mine ? new Date(mine.ClockIn).toISOString() : '',
    onShift: wuOnShift_(db, today),
    myTasks: tasks.filter(function (r) { return r.AssignedTo === user.username || (r.Status === 'Done' && r.CompletedBy === user.name); })
      .map(function (r) { return wuTaskOut_(r, now); }),
    unassigned: tasks.filter(function (r) { return !r.AssignedTo && r.Status !== 'Done'; }).length
  };
}

function wuManagerView_(db, today, now) {
  var tasks = db.TaskLog.rows().filter(function (r) { return r.Date === today; }).map(function (r) { return wuTaskOut_(r, now); });
  var since = new Date(now.getTime() - 7 * 864e5);
  var sinceStr = Utilities.formatDate(since, WU_TZ, 'yyyy-MM-dd');
  var people = {};
  db.Shifts.rows().forEach(function (s) {
    if (s.Date < sinceStr) return;
    var p = people[s.Username] = people[s.Username] || { username: s.Username, name: s.Name, shifts: 0, hours: 0, assigned: 0, done: 0, onTime: 0 };
    p.shifts += 1;
    p.hours += Number(s.Hours) || (s.ClockOut ? 0 : Math.max(0, (now - new Date(s.ClockIn)) / 36e5));
  });
  db.TaskLog.rows().forEach(function (r) {
    if (r.Date < sinceStr) return;
    if (r.AssignedTo) {
      var p = people[r.AssignedTo] = people[r.AssignedTo] || { username: r.AssignedTo, name: r.AssignedName, shifts: 0, hours: 0, assigned: 0, done: 0, onTime: 0 };
      if (r.Date < today || r.Status === 'Done' || new Date(r.DueAt) < now) p.assigned += 1;
      if (r.Status === 'Done') { p.done += 1; if (r.OnTime === 'Yes') p.onTime += 1; }
    }
  });
  var shifts = db.Shifts.rows().filter(function (s) { return s.Date >= sinceStr; }).map(function (s) {
    return { date: s.Date, username: s.Username, name: s.Name,
      clockIn: new Date(s.ClockIn).toISOString(), clockOut: s.ClockOut ? new Date(s.ClockOut).toISOString() : '',
      hours: Number(s.Hours) || '' };
  }).reverse();
  return {
    ok: true,
    serverTime: now.toISOString(),
    onShift: wuOnShift_(db, today),
    tasks: tasks,
    people: Object.keys(people).map(function (k) {
      var p = people[k]; p.hours = Math.round(p.hours * 10) / 10; return p;
    }),
    shifts: shifts.slice(0, 60),
    taskList: db.TaskList.rows().map(function (t) {
      return { taskId: t.TaskId, title: t.Title, times: String(t.Times), active: String(t.Active) !== 'No' };
    })
  };
}

/* ------------------------------------------------------------------ */
/* Task generation and the even split                                  */
/* ------------------------------------------------------------------ */
function wuParseTimes_(times) {
  return String(times || '').split(',').map(function (s) { return s.trim(); })
    .filter(function (s) { return /^\d{1,2}:\d{2}$/.test(s); });
}

function wuEnsureToday_(db, today) {
  var existing = {};
  db.TaskLog.rows().forEach(function (r) { if (r.Date === today) existing[r.Key] = true; });
  db.TaskList.rows().forEach(function (t) {
    if (String(t.Active) === 'No') return;
    wuParseTimes_(t.Times).forEach(function (hm) {
      var key = today + '|' + t.TaskId + '|' + hm;
      if (existing[key]) return;
      var parts = hm.split(':');
      var due = wuLocalDate_(today, Number(parts[0]), Number(parts[1]));
      db.TaskLog.append([key, today, t.TaskId, t.Title, due, '', '', 'Open', '', '', '', '']);
      existing[key] = true;
    });
  });
}

function wuLocalDate_(day, h, m) {
  var guess = new Date(day + 'T' + ('0' + h).slice(-2) + ':' + ('0' + m).slice(-2) + ':00Z');
  var shown = Utilities.formatDate(guess, WU_TZ, 'HH:mm');
  var diffMin = (Number(shown.slice(0, 2)) * 60 + Number(shown.slice(3))) - (h * 60 + m);
  if (diffMin > 720) diffMin -= 1440;
  if (diffMin < -720) diffMin += 1440;
  return new Date(guess.getTime() - diffMin * 60000);
}

function wuAssign_(db, today, now) {
  var onShift = wuOnShift_(db, today);
  var names = {};
  onShift.forEach(function (p) { names[p.username] = p.name; });
  var open = db.TaskLog.rows().filter(function (r) { return r.Date === today && r.Status !== 'Done'; })
    .sort(function (a, b) { return new Date(a.DueAt) - new Date(b.DueAt) || (a.Key < b.Key ? -1 : 1); });

  var load = {};
  onShift.forEach(function (p) { load[p.username] = 0; });
  var toSplit = [];
  open.forEach(function (r) {
    if (r.ManualAssign === 'Yes' && names[r.AssignedTo]) load[r.AssignedTo] += 1;
    else toSplit.push(r);
  });

  var order = onShift.slice().sort(function (a, b) { return a.clockIn < b.clockIn ? -1 : 1; })
    .map(function (p) { return p.username; });

  toSplit.forEach(function (r) {
    var pick = '';
    if (order.length) {
      var min = Math.min.apply(null, order.map(function (u) { return load[u]; }));
      if (names[r.AssignedTo] && load[r.AssignedTo] === min) pick = r.AssignedTo;
      else pick = order.filter(function (u) { return load[u] === min; })[0];
      load[pick] += 1;
    }
    if (pick !== r.AssignedTo || r.ManualAssign) {
      db.TaskLog.update(r._row, { AssignedTo: pick, AssignedName: pick ? names[pick] : '', ManualAssign: '' });
    }
  });
}

function wuSaveTaskList_(db, tasks) {
  var rows = db.TaskList.rows();
  var byId = {};
  rows.forEach(function (r) { byId[r.TaskId] = r; });
  var maxId = 0;
  rows.forEach(function (r) { var n = Number(String(r.TaskId).replace(/\D/g, '')); if (n > maxId) maxId = n; });
  tasks.forEach(function (t) {
    var title = String(t.title || '').trim().slice(0, 120);
    var times = wuParseTimes_(t.times).join(', ');
    if (!title || !times) return;
    var active = t.active === false ? 'No' : 'Yes';
    if (t.taskId && byId[t.taskId]) {
      db.TaskList.update(byId[t.taskId]._row, { Title: title, Times: times, Active: active });
    } else {
      maxId += 1;
      db.TaskList.append(['T' + maxId, title, times, active]);
    }
  });
  var today = Utilities.formatDate(new Date(), WU_TZ, 'yyyy-MM-dd');
  var off = {};
  db.TaskList.rows().forEach(function (r) { if (String(r.Active) === 'No') off[r.TaskId] = true; });
  var removeRows = db.TaskLog.rows().filter(function (r) { return r.Date === today && off[r.TaskId] && r.Status !== 'Done'; })
    .map(function (r) { return r._row; }).sort(function (a, b) { return b - a; });
  removeRows.forEach(function (n) { db.TaskLog.deleteRow(n); });
}

function wuOpenShift_(db, username, today) {
  username = String(username || '').toLowerCase();
  return db.Shifts.find(function (s) { return s.Date === today && s.Username === username && !s.ClockOut; });
}

/* ------------------------------------------------------------------ */
/* Small sheet helper                                                  */
/* ------------------------------------------------------------------ */
function wuOpen_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var db = {};
  Object.keys(WU_TABS).forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      sh.getRange(1, 1, 1, WU_TABS[name].length).setValues([WU_TABS[name]]).setFontWeight('bold');
      sh.setFrozenRows(1);
      if (name === 'TaskList') {
        var rng = sh.getRange(2, 1, WU_STARTER_TASKS.length, 4);
        rng.setNumberFormat('@');
        rng.setValues(WU_STARTER_TASKS.map(function (t) { return [t[0], t[1], t[2], 'Yes']; }));
      }
    }
    db[name] = wuTable_(sh, WU_TABS[name]);
  });
  return db;
}

function wuTable_(sh, headers) {
  var cache = null;
  function load() {
    if (cache) return cache;
    var last = sh.getLastRow();
    var values = last > 1 ? sh.getRange(2, 1, last - 1, headers.length).getValues() : [];
    cache = values.map(function (v, i) {
      var o = { _row: i + 2 };
      headers.forEach(function (h, j) {
        var val = v[j];
        if (h === 'Date' && val instanceof Date) val = Utilities.formatDate(val, WU_TZ, 'yyyy-MM-dd');
        if (h === 'Times' && val instanceof Date) val = Utilities.formatDate(val, WU_TZ, 'H:mm');
        if ((h === 'StartTime' || h === 'EndTime') && val instanceof Date) val = Utilities.formatDate(val, WU_TZ, 'HH:mm');
        if ((h === 'Username' || h === 'AssignedTo' || h === 'FromUser' || h === 'ToUser' || h === 'CreatedBy') && val) {
          val = String(val).toLowerCase();
        }
        o[h] = val;
      });
      return o;
    });
    return cache;
  }
  return {
    rows: function () { return load().filter(function (r) { return !r._deleted; }); },
    find: function (fn) { return this.rows().filter(fn)[0] || null; },
    append: function (arr) {
      var row = Math.max(sh.getLastRow(), 1) + 1;
      var rng = sh.getRange(row, 1, 1, headers.length);
      rng.setNumberFormats([headers.map(function (h) { return WU_TEXT_COLS[h] ? '@' : 'General'; })]);
      rng.setValues([arr]);
      cache = null;
    },
    update: function (row, fields) {
      Object.keys(fields).forEach(function (k) {
        var col = headers.indexOf(k);
        if (col >= 0) sh.getRange(row, col + 1).setValue(fields[k]);
      });
      var r = load().filter(function (x) { return x._row === row; })[0];
      if (r) Object.keys(fields).forEach(function (k) { r[k] = fields[k]; });
    },
    deleteRow: function (row) { sh.deleteRow(row); cache = null; }
  };
}
