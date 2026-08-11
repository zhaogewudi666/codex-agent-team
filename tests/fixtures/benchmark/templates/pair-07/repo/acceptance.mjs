import assert from "node:assert/strict";
import {renderTaskList} from "./src/task-list.mjs";

assert.equal(renderTaskList([]), '<ul aria-label="Tasks"></ul>');
assert.equal(
  renderTaskList([{id: "t-1", label: "Read <draft>", completed: true}]),
  '<ul aria-label="Tasks"><li data-task-id="t-1"><span>Read &lt;draft&gt;</span><span class="state">completed</span></li></ul>'
);
assert.equal(
  renderTaskList([{id: "a&b", label: 'Use "quotes" & apostrophes', completed: false}]),
  '<ul aria-label="Tasks"><li data-task-id="a&amp;b"><span>Use &quot;quotes&quot; &amp; apostrophes</span><span class="state">open</span></li></ul>'
);
assert.equal(
  renderTaskList([{id: "first", label: "First", completed: false}, {id: "second", label: "Second", completed: true}]),
  '<ul aria-label="Tasks"><li data-task-id="first"><span>First</span><span class="state">open</span></li><li data-task-id="second"><span>Second</span><span class="state">completed</span></li></ul>'
);
assert.throws(() => renderTaskList([{id: "x", label: "bad", completed: "yes"}]), /completed.*boolean/i);
