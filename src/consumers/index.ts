// The consumers the daemon loads. Later slices add theirs here (one import, one list entry).
import type { Consumer } from '../daemon/bus.ts';
import { logConsumer } from './log.ts';
import { fixturesConsumer } from './fixtures.ts';
import { turnsConsumer } from './turns.ts';
import { sessionsConsumer } from './sessions.ts';
import { herdrStateConsumer } from './herdr-state.ts';
import { notifyConsumer } from './notify.ts';

export function builtinConsumers(): Consumer[] {
  return [logConsumer(), fixturesConsumer(), turnsConsumer(), sessionsConsumer(), herdrStateConsumer(), notifyConsumer()];
}
