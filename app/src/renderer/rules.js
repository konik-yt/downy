/* global $, el, state, saveSetting, renderSettings, render, defaultHint */
// Folder rules in Settings, Saving: the list of rules and the window that adds or changes one.
(() => {
  const select = () => $("ruleForm").elements.ruleFor;
  const input = () => $("ruleForm").elements.ruleValue;
  const TYPED = {
    ext: { label: "File extensions", placeholder: "pdf, epub" },
    site: { label: "Website", placeholder: "github.com" },
  };
  let editing = -1; // the place of the rule being changed, or -1 for a new one
  let dir = "";
  let saving = false;

  const nameOf = (r) => {
    if (r.by === "site") return `Files from ${r.value}`;
    if (r.by === "ext") return `Files ending in ${r.value.split(", ").map((x) => `.${x}`).join(", ")}`;
    return [...select().options].find((o) => o.value === r.value)?.textContent || r.value;
  };

  window.renderRules = () => {
    const rules = state.settings.folderRules;
    $("rulesCard").hidden = !rules.length;
    $("rulesCard").replaceChildren(...rules.map((r, i) => {
      const name = nameOf(r);
      const row = el("div", "field rule");
      const text = el("span", "field-text");
      text.append(el("span", "field-label", name), el("span", "field-help path", r.dir));
      const acts = el("span", "rule-acts");
      const iconButton = (what, ic, onclick) => {
        const b = el("button", "icon-btn");
        b.type = "button";
        b.title = what;
        b.setAttribute("aria-label", `${what}: ${name}`);
        b.innerHTML = icon(ic);
        b.onclick = onclick;
        return b;
      };
      if (i) acts.append(iconButton("Move up", "arrowUp", () => save(rules.with(i - 1, r).with(i, rules[i - 1]))));
      const change = el("button", "btn", "Change");
      change.type = "button";
      change.setAttribute("aria-label", `Change: ${name}`);
      change.onclick = () => openRule(i);
      acts.append(change, iconButton("Remove", "trash", () => save(rules.filter((x) => x !== r))));
      row.append(text, acts);
      return row;
    }));
  };

  // The list is drawn again after a click, so the focus would fall out of it.
  async function save(folderRules) {
    await saveSetting({ folderRules }).catch(() => {});
    $("ruleAdd").focus();
  }

  function showError(text) {
    $("ruleError").textContent = text;
    $("ruleError").hidden = !text;
  }

  function showFields() {
    const typed = TYPED[select().value];
    $("ruleValueRow").hidden = !typed;
    if (typed) {
      $("ruleValueLabel").textContent = typed.label;
      input().placeholder = typed.placeholder;
    }
    $("ruleDir").textContent = $("ruleDir").title = dir || "No folder chosen";
  }

  function openRule(i) {
    editing = i;
    const r = state.settings.folderRules[i];
    dir = r?.dir || "";
    select().value = !r ? "document" : r.by === "type" ? r.value : r.by;
    input().value = r && r.by !== "type" ? r.value : "";
    $("ruleTitle").textContent = r ? "Change folder rule" : "Add folder rule";
    showError("");
    showFields();
    $("ruleDialog").showModal();
    select().focus();
  }

  // The main process checks the rule and answers what is wrong with it, which shows in the window.
  async function submit() {
    if (saving) return;
    saving = true;
    $("ruleSave").disabled = true;
    try {
      const kind = select().value;
      const rule = { by: TYPED[kind] ? kind : "type", value: TYPED[kind] ? input().value : kind, dir };
      const rules = state.settings.folderRules;
      const res = await downy.setSettings({ folderRules: editing < 0 ? [...rules, rule] : rules.with(editing, rule) });
      if (!res.ok) return showError(res.error);
      state.settings = res.data;
      renderSettings();
      render();
      defaultHint();
      $("ruleDialog").close();
      $("ruleAdd").focus();
    } finally {
      saving = false;
      $("ruleSave").disabled = false;
    }
  }

  window.wireRules = () => {
    $("ruleAdd").onclick = () => openRule(-1);
    $("ruleCancel").onclick = () => $("ruleDialog").close();
    select().addEventListener("change", () => {
      input().value = "";
      showError("");
      showFields();
      if (TYPED[select().value]) input().focus();
    });
    input().addEventListener("input", () => showError(""));
    $("ruleDirBtn").onclick = async () => {
      const res = await downy.chooseRuleFolder(dir);
      if (!res.ok) return showError(res.error);
      if (!res.data) return;
      dir = res.data;
      showError("");
      showFields();
    };
    $("ruleForm").addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
  };
})();
