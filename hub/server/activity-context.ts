/**
 * @file activity-context.ts
 * @brief Verified operation origin, carried through asynchronous dispatch and scene steps.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActivityActor, ActivityContext } from '../shared/activity.js';

const activity = new AsyncLocalStorage<ActivityContext>();

/** @brief Read the actor associated with the current asynchronous operation. */
export function currentActivity(): ActivityContext | undefined {
  return activity.getStore();
}

/** @brief Run an operation within the supplied activity context. */
export function withActivity<T>(context: ActivityContext, operation: () => T): T {
  return activity.run(context, operation);
}

/** @brief Project an authorized cloud identity into the hub activity journal. */
export function cloudActivityActor(userId: string, name?: string): ActivityActor {
  const clean =
    name
      ?.replace(/[\x00-\x1f\x7f]/g, ' ')
      .trim()
      .slice(0, 128) || '';
  return { source: 'cloud', name: clean || userId || 'Пользователь облака', id: userId };
}
