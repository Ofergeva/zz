import { Length } from "./units.js";
export const Shape = Object.freeze({ Square: ($0) => Object.freeze({ $tag: 'Square', $0 }), Circle: ($0) => Object.freeze({ $tag: 'Circle', $0 }) });
export function perimeter(shape) {
  return (() => {
  const __match_9 = shape;
  if ((__match_9 !== null && typeof __match_9 === "object" && __match_9.$tag === "Square")) {
    const side = __match_9.$0;
    return new Length((side.meters * 4));
  }
   else if ((__match_9 !== null && typeof __match_9 === "object" && __match_9.$tag === "Circle")) {
    const r = __match_9.$0;
    return new Length(((2 * 3.14159) * r.meters));
  }
})();
}