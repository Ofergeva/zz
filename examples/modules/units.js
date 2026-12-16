const __zz = {
  with(o, changes) {
    return Object.assign(Object.create(Object.getPrototypeOf(o)), o, changes);
  }
};
export class Length {
  constructor(meters) {
    this.meters = meters;
  }
  show() {
    return `${this.meters}m`;
  }
  plus(other) {
    return __zz.with(this, { "meters": (this.meters + other.meters) });
  }
}