/**
 * Builds the dashboard object from its parts by copying property descriptors, so getters and setters stay live
 * (a spread or `Object.assign` would read each getter once and store its value). Methods stay own, enumerable
 * properties. Two parts must not define the same member.
 */
export function compose<T extends object>(...parts: object[]): T {
  const app = {};
  for (const part of parts) {
    for (const key of Reflect.ownKeys(part)) {
      if (Object.hasOwn(app, key)) throw new Error(`Duplicate dashboard member: ${String(key)}`);
    }
    Object.defineProperties(app, Object.getOwnPropertyDescriptors(part));
  }
  return app as T;
}
