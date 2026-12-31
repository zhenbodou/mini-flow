(() => {
  const el = id => document.getElementById(id);
  if (!el("batch-lab")) return;
  const value = id => Math.max(+el(id).min, Math.min(+el(id).max, Math.trunc(+el(id).value || 0)));
  let steps, cursor;
  function simulate(a, b, cap) {
    let queue = [], waiting = [], offset = 0, sent = [];
    const history = [];
    function record(action, batch = []) {
      history.push({action, batch, num: waiting.length, offset, sent: sent.slice(), rest: waiting.slice()});
    }
    function take(flush) {
      const batch = waiting.splice(0, cap);
      offset += batch.length;
      record(flush ? "flush 取走尾批" : "get_batch 取走满批", batch);
      let count = 0;
      while (queue.length && offset >= queue[0].n) {
        const frame = queue.shift();
        offset -= frame.n;
        sent.push(frame.name);
        record("推理已完成，pop 并发送帧 " + frame.name, batch);
        count++;
      }
      if (!count) record("推理已完成，队首帧还差样本，暂不发送", batch);
    }
    record("初始状态，等待 A");
    for (const [name, n] of [["A", a], ["B", b]]) {
      if (n === 0) {
        sent.push(name);
        record("帧 " + name + " 无选中目标，直接转发，不进入组批队列");
        continue;
      }
      queue.push({name,n});
      for (let i = 1; i <= n; i++) waiting.push(name + i);
      record("push 帧 " + name + "，增加 " + n + " 个样本");
      while (waiting.length >= cap) take(false);
    }
    if (waiting.length) take(true);
    record("结束，两帧都已发出");
    return history;
  }
  function render() {
    const s = steps[cursor];
    el("back").disabled = cursor === 0;
    el("next").disabled = cursor === steps.length - 1;
    el("batch-log").innerHTML = `<strong>第 ${cursor + 1} / ${steps.length} 步　${s.action}</strong>
      <p>本次批次　${s.batch.join(" · ") || "—"}</p>
      <p>尚未取走　${s.rest.join(" · ") || "—"}</p>
      <p>num = ${s.num}　offset = ${s.offset}　已发送帧　${s.sent.join("、") || "无"}</p>`;
  }
  function reset() {
    steps = simulate(value("people-a"), value("people-b"), value("capacity"));
    cursor = 0;
    render();
  }
  ["people-a","people-b","capacity"].forEach(id => {
    el(id).onchange = () => {el(id).value = value(id); reset();};
    el(id).oninput = reset;
  });
  el("reset").onclick = reset;
  el("back").onclick = () => { if (cursor) cursor--; render(); };
  el("next").onclick = () => { if (cursor < steps.length-1) cursor++; render(); };
  reset();
  const gate = el("gate");
  function inspect() {
    const threshold = +gate.value;
    const scores = [97,92,42,78,88,83];
    const survivors = [];
    const rows = scores.map((score,i) => {
      const name = "ABCDEF"[i];
      const reason = i===0 ? "类别不符" : i===1 ? "面积不足" : score<threshold ? "分数不足" :
        i===3 ? "ROI 外" : i===4 ? "被屏蔽" : "";
      if (!reason) survivors.push(name);
      return `<tr><td>${name}</td><td>${(score/100).toFixed(2)}</td><td>${reason || "进入下一阶段"}</td></tr>`;
    });
    el("gate-log").innerHTML = `<p>门槛 ${(threshold/100).toFixed(2)}　进入时间规则的目标　<strong>${survivors.join("、") || "无"}</strong></p>
      <table><thead><tr><th>目标</th><th>分数</th><th>首次被拦截的原因</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
  }
  gate.oninput = inspect;
  inspect();
})();

(() => {
  const byId = id => document.getElementById(id);
  const shift = byId("shift-box");
  if (shift) {
    function drawOverlap() {
      const x = Number(shift.value);
      const area = Math.max(0, 100 - x) * 100;
      const iou = area / (20000 - area);
      for (const id of ["box-b", "b-caption"]) byId(id).setAttribute("x", 10 + x);
      byId("iou-answer").textContent =
        x + " px · 交集 " + area + " · IoU ≈ " + iou.toFixed(3) +
        (iou >= 0.3 ? " · 只留 A" : " · 保留 A 和 B");
    }
    shift.addEventListener("input", drawOverlap);
    drawOverlap();
  }
  const votes = byId("vote-demo");
  if (votes) {
    function drawVotes() {
      const bits = Array.from(votes.querySelectorAll("input"), box => Number(box.checked));
      const count = bits.reduce((a, b) => a + b, 0);
      const reasons = [];
      if (!bits[3]) reasons.push("当前没有候选");
      if (count < 2) reasons.push("不足两票");
      if (!bits[0]) reasons.push("最早一格没有候选");
      byId("vote-answer").textContent = bits.join("") + " · " + count + " 票 · " +
        (reasons.join("，") || "通过窗口，继续检查冷却");
    }
    votes.addEventListener("change", drawVotes);
    drawVotes();
  }
})();

(() => {
  const lesson = document.getElementById("memory-lesson");
  if (!lesson) return;
  const read = id => document.getElementById(id).value;
  function update() {
    const [w, h] = read("mem-shape").split(",").map(Number);
    const size = Number(read("mem-type"));
    const count = Number(read("mem-count"));
    const bytes = w * h * 3 * size * count;
    document.getElementById("mem-answer").textContent =
      `${count} 张图 · ${w} × ${h} × 3 × ${size} × ${count} = ${bytes.toLocaleString("en-US")} B（约 ${(bytes / 1048576).toFixed(2)} MiB）`;
  }
  lesson.addEventListener("input", update);
  update();
})();

(() => {
  const panel = document.getElementById("case-trace");
  if (!panel) return;
  const read = key => document.getElementById("trace-" + key).value;
  const report = document.getElementById("trace-report");
  function replay() {
    const limit = read("score");
    const bits = read("history");
    const seconds = Number(read("elapsed"));
    const scoreOK = 0.83 >= Number(limit);
    const votes = bits.split("1").length - 1;
    const historyOK = bits[0] === "1" && bits[3] === "1" && votes >= 2;
    const elapsedOK = seconds >= 3;
    const lines = [
      "① 分数　" + (scoreOK ? "通过，0.83 ≥ " : "拦下，0.83 < ") + limit,
      "② 窗口　" + (!scoreOK ? "未执行" : historyOK ?
        "通过，首尾都有候选，共 " + votes + " 票" : "拦下，最早一格没有候选"),
      "③ 冷却　" + (!scoreOK || !historyOK ? "未执行" : elapsedOK ?
        "通过，已过 " + seconds + " 秒，继续检查组合和去重" : "拦下，还差 1 秒")
    ];
    report.textContent = lines.join("\n");
  }
  panel.addEventListener("change", replay);
  replay();
})();
