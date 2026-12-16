import { upper } from "../../../std/string.js";
export function greet(name) {
  return `Hello, ${name}!`;
}
export function shout(name) {
  return `${upper(name)}!!!`;
}
export function add(a, b) {
  return (a + b);
}