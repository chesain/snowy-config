// The consumers the daemon loads. Later slices add theirs here (one import, one list entry).
import type { Consumer } from '../daemon/bus.ts';
import { logConsumer } from './log.ts';
import { fixturesConsumer } from './fixtures.ts';
import { turnsConsumer } from './turns.ts';
import { sessionsConsumer } from './sessions.ts';
import { vscodeConsumer } from './vscode.ts';
import { paceguardConsumer } from './paceguard.ts';
import { herdrStateConsumer } from './herdr-state.ts';
import { notifyConsumer } from './notify.ts';
import { envguardConsumer } from '../slice11/envguard.ts';

export function builtinConsumers(): Consumer[] {
  return [logConsumer(), fixturesConsumer(), turnsConsumer(), sessionsConsumer(), vscodeConsumer(), paceguardConsumer(), herdrStateConsumer(), notifyConsumer(), envguardConsumer()];
}
