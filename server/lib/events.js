'use strict';
/* In-memory event ring buffer shown on the dashboard ("what is the system doing right now"). */
class EventLog {
  constructor(max = 400) {
    this.max = max;
    this.seq = 0;
    this.items = [];
  }
  push(kind, msg, data) {
    const e = { seq: ++this.seq, ts: Date.now(), kind, msg, data };
    this.items.push(e);
    if (this.items.length > this.max) this.items.shift();
    return e;
  }
  since(seq = 0, limit = 200) {
    return this.items.filter((e) => e.seq > seq).slice(-limit);
  }
}
module.exports = { EventLog };
