(() => {
  const el = id => document.getElementById(id);
  if (!el("batch-lab")) return;
  const value = id => Math.max(1, Math.min(+el(id).max, Math.trunc(+el(id).value || 1)));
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
