export function parse(jsonStr) {
  try {
      return JSON.parse(jsonStr);
    } catch (e) {
      return null;
    }
}
export function parseArray(jsonStr) {
  try {
      const result = JSON.parse(jsonStr);
      if (Array.isArray(result)) return result;
      return [];
    } catch (e) {
      return [];
    }
}
export function parseIntArray(jsonStr) {
  try {
      const result = JSON.parse(jsonStr);
      if (Array.isArray(result)) return result;
      return [];
    } catch (e) {
      return [];
    }
}
export function parseStrArray(jsonStr) {
  try {
      const result = JSON.parse(jsonStr);
      if (Array.isArray(result)) return result;
      return [];
    } catch (e) {
      return [];
    }
}
export function isArray(obj) {
  return Array.isArray(obj);
}
export function stringify(obj) {
  return JSON.stringify(obj);
}
export function format(obj, indent) {
  return JSON.stringify(obj, null, indent);
}
export function isValid(jsonStr) {
  try {
      JSON.parse(jsonStr);
      return true;
    } catch (e) {
      return false;
    }
}
export function get(obj, path) {
  const parts = path.split('.');
    let current = obj;
    for (const part of parts) {
      if (current === null || current === undefined) return null;
      current = current[part];
    }
    return current;
}
export function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}
export function merge(left, right) {
  return { ...left, ...right };
}
export function keys(obj) {
  return Object.keys(obj);
}
export function values(obj) {
  return Object.values(obj);
}