/** @file Verified operation origin, carried through asynchronous dispatch and scene steps. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActivityActor, ActivityContext } from '../shared/activity.js';

const activity = new AsyncLocalStorage<ActivityContext>();

export function currentActivity(): ActivityContext | undefined {
  return activity.getStore();
}

export function withActivity<T>(context: ActivityContext, operation: () => T): T {
  return activity.run(context, operation);
}

export function cloudActivityActor(userId: string, name?: string): ActivityActor {
  const clean =
    name
      ?.replace(/[\x00-\x1f\x7f]/g, ' ')
      .trim()
      .slice(0, 128) || '';
  return { source: 'cloud', name: clean || userId || 'Пользователь облака', id: userId };
}
