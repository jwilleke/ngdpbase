/**
 * #2965: in-process helpers another add-on calls on CalendarDataManager:
 * `reserve` books a slot (TENTATIVE by default) after the conflict check,
 * `setChecklist` keeps a checklist result in `_private`, `confirm` moves a
 * TENTATIVE booking to CONFIRMED. None of them is reachable over HTTP.
 */
import os from 'os';
import path from 'path';
import { promises as fsp } from 'fs';
import CalendarDataManager, { CalendarConflictError, type CalendarViewer } from '../managers/CalendarDataManager';

let dir: string;
let m: CalendarDataManager;

const slot = {
  calendarId: 'gear',
  title: 'Tent loan',
  start: '2026-12-05T10:00:00',
  end: '2026-12-05T12:00:00'
};

const requester = {
  requester: '@ann-id',
  requesterEmail: 'ann@example.org',
  notes: 'two tents'
};

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cal-reserve-helpers-'));
  m = new CalendarDataManager(dir);
  await m.load();
});

afterEach(async () => { await fsp.rm(dir, { recursive: true, force: true }); });

describe('CalendarDataManager.reserve', () => {
  test('books the slot as TENTATIVE, CONFIDENTIAL and OPAQUE by default', async () => {
    const ev = await m.reserve({ ...slot, createdBy: '@ann-id', _private: requester });
    expect(ev.status).toBe('TENTATIVE');
    expect(ev.class).toBe('CONFIDENTIAL');
    expect(ev.transp).toBe('OPAQUE');
    expect(ev._private).toEqual(requester);
    expect(m.getById(ev.id)?.status).toBe('TENTATIVE');
  });

  test('a caller may ask for CONFIRMED', async () => {
    const ev = await m.reserve({ ...slot, status: 'CONFIRMED' });
    expect(ev.status).toBe('CONFIRMED');
  });

  test('a TENTATIVE booking holds its slot: an overlapping call is refused and stores nothing', async () => {
    await m.reserve(slot);
    const before = m.count();
    await expect(m.reserve({ ...slot, start: '2026-12-05T11:00:00', end: '2026-12-05T13:00:00' }))
      .rejects.toBeInstanceOf(CalendarConflictError);
    await expect(m.reserve(slot)).rejects.toThrow(/already reserved.*different time/s);
    expect(m.count()).toBe(before);
  });

  test('a back-to-back slot and another calendar are not a conflict', async () => {
    await m.reserve(slot);
    await expect(m.reserve({ ...slot, start: '2026-12-05T12:00:00', end: '2026-12-05T14:00:00' })).resolves.toBeDefined();
    await expect(m.reserve({ ...slot, calendarId: 'hall' })).resolves.toBeDefined();
  });

  test('refuses a missing title, a bad time and an end that is not after the start, naming the next step', async () => {
    await expect(m.reserve({ ...slot, title: '' })).rejects.toThrow(/title is required/);
    await expect(m.reserve({ ...slot, start: 'next week' })).rejects.toThrow(/ISO 8601/);
    await expect(m.reserve({ ...slot, end: slot.start })).rejects.toThrow(/after the start/);
    expect(m.count()).toBe(0);
  });
});

describe('CalendarDataManager.setChecklist', () => {
  const result = { ticked: ['tents counted', 'poles bagged'], by: '@bob-id', at: '2026-12-06T09:00:00.000Z' };

  test('stores the result in _private.checklist and keeps requester, requesterEmail and notes', async () => {
    const ev = await m.reserve({ ...slot, _private: requester });
    const out = await m.setChecklist(ev.id, result);
    expect(out._private).toEqual({ ...requester, checklist: result });
    expect(m.getById(ev.id)?._private).toEqual({ ...requester, checklist: result });
  });

  test('a second result replaces the first checklist and still keeps the requester block', async () => {
    const ev = await m.reserve({ ...slot, _private: requester });
    await m.setChecklist(ev.id, result);
    const second = { ticked: ['poles bagged'], by: '@cy-id', at: '2026-12-07T09:00:00.000Z' };
    const out = await m.setChecklist(ev.id, second);
    expect(out._private).toEqual({ ...requester, checklist: second });
  });

  test('works on an event with no _private block', async () => {
    const ev = await m.reserve(slot);
    const out = await m.setChecklist(ev.id, result);
    expect(out._private).toEqual({ checklist: result });
  });

  test('an id that is not there is refused with the next step, and nothing is stored', async () => {
    await expect(m.setChecklist('nope', result)).rejects.toThrow(/Event not found: nope.*reserve/s);
    expect(m.count()).toBe(0);
  });

  test('is shown to the requester and a manager, and hidden from another viewer', async () => {
    const ev = await m.reserve({ ...slot, _private: requester });
    const stored = await m.setChecklist(ev.id, result);
    const owner: CalendarViewer = { identityId: '@ann-id', isAuthenticated: true, canManage: false };
    const manager: CalendarViewer = { identityId: '@mgr-id', isAuthenticated: true, canManage: true };
    const other: CalendarViewer = { identityId: '@zed-id', isAuthenticated: true, canManage: false };
    expect(m.stripPrivate(stored, owner)._private?.['checklist']).toEqual(result);
    expect(m.stripPrivate(stored, manager)._private?.['checklist']).toEqual(result);
    expect(m.stripPrivate(stored, other)._private).toBeUndefined();
    expect(m.toFullCalendar(stored, other).extendedProps?.['_private']).toBeUndefined();
  });
});

describe('CalendarDataManager.confirm', () => {
  test('moves a TENTATIVE booking to CONFIRMED and keeps its _private block', async () => {
    const ev = await m.reserve({ ...slot, _private: requester });
    await m.setChecklist(ev.id, { ticked: ['ok'], by: '@bob-id', at: '2026-12-06T09:00:00.000Z' });
    const out = await m.confirm(ev.id);
    expect(out.status).toBe('CONFIRMED');
    expect(m.getById(ev.id)?.status).toBe('CONFIRMED');
    expect(out._private?.['requester']).toBe('@ann-id');
    expect(out._private?.['checklist']).toBeDefined();
  });

  test('an id that is not there is refused with the next step', async () => {
    await expect(m.confirm('nope')).rejects.toThrow(/Event not found: nope.*reserve/s);
  });

  test('a CONFIRMED booking stays CONFIRMED, a CANCELLED one is refused', async () => {
    const ok = await m.reserve({ ...slot, status: 'CONFIRMED' });
    expect((await m.confirm(ok.id)).status).toBe('CONFIRMED');
    const gone = await m.reserve({ ...slot, start: '2026-12-06T10:00:00', end: '2026-12-06T11:00:00' });
    await m.update(gone.id, { status: 'CANCELLED' });
    await expect(m.confirm(gone.id)).rejects.toThrow(/CANCELLED.*reserve/s);
    expect(m.getById(gone.id)?.status).toBe('CANCELLED');
  });
});
