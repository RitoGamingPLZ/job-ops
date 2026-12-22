import { fieldKey, type FormSnapshot, type SnapshotField } from "../form-model";
import type { FieldControl } from "../types";

/**
 * Reads the visible application form out of a page. The script runs inside the page (Playwright
 * `evaluate`) and is plain JavaScript in a string on purpose: a bundler or transpiler can inject
 * helpers into a function that Playwright then serializes without them. Tests run the same string
 * in jsdom.
 *
 * It returns raw controls; `buildSnapshot` derives the stable keys in Node.
 */
export const EXTRACT_FORM_SOURCE = `(function (opts) {
  var assumeVisible = !!(opts && opts.assumeVisible);
  var counter = window.__jobopsCounter || 0;
  function visible(el) {
    if (assumeVisible) return true;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function clean(value) { return (value || '').replace(/\\s+/g, ' ').trim(); }
  function textOf(el) { return el ? clean(el.innerText || el.textContent) : ''; }
  function handle(el) {
    if (!el.getAttribute('data-jobops-id')) el.setAttribute('data-jobops-id', String(++counter));
    window.__jobopsCounter = counter;
    return '[data-jobops-id="' + el.getAttribute('data-jobops-id') + '"]';
  }
  function attr(value) { return String(value).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"'); }
  function stable(el) {
    var tag = el.tagName.toLowerCase();
    if (el.getAttribute('name')) return tag + '[name="' + attr(el.getAttribute('name')) + '"]';
    if (el.id) return tag + '[id="' + attr(el.id) + '"]';
    return tag;
  }
  function withoutControls(label) {
    var copy = label.cloneNode(true);
    var inner = copy.querySelectorAll('input, select, textarea, button');
    for (var i = 0; i < inner.length; i++) inner[i].remove();
    return clean(copy.textContent);
  }
  // A label that wraps the whole widget carries its title in a nested label-like element.
  function labelText(labelEl) {
    var specific = labelEl.querySelector('[class*="label"], [class*="Label"]');
    if (specific && !specific.querySelector('input, select, textarea') && textOf(specific)) return textOf(specific);
    return withoutControls(labelEl);
  }
  function labelOf(el) {
    var ids = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean);
    if (ids.length) {
      var joined = clean(ids.map(function (id) { return textOf(document.getElementById(id)); }).join(' '));
      if (joined) return joined;
    }
    if (el.getAttribute('aria-label')) return clean(el.getAttribute('aria-label'));
    var labels = el.labels && el.labels.length ? Array.prototype.slice.call(el.labels) : [];
    if (!labels.length && el.id) {
      var byFor = document.querySelector('label[for="' + attr(el.id) + '"]');
      if (byFor) labels = [byFor];
    }
    if (labels.length) { var own = labelText(labels[0]); if (own) return own; }
    var wrap = el.closest('label');
    if (wrap) { var wrapped = labelText(wrap); if (wrapped) return wrapped; }
    var group = el.closest('fieldset, [role="group"], [role="radiogroup"]');
    if (group) {
      var legend = group.querySelector('legend') || group.querySelector('[class*="label"]');
      if (legend && textOf(legend)) return textOf(legend);
      if (group.getAttribute('aria-label')) return clean(group.getAttribute('aria-label'));
    }
    var holder = el.closest('[class*="field"], [class*="question"], [class*="Field"], [class*="Question"], [data-field]');
    if (holder) {
      var title = holder.querySelector('label, legend, [class*="label"], [class*="Label"]');
      if (title && textOf(title) && !title.contains(el)) return textOf(title);
    }
    return clean(el.getAttribute('placeholder') || el.getAttribute('name') || '');
  }
  function questionOf(radio) {
    var group = radio.closest('fieldset, [role="radiogroup"], [role="group"]');
    if (group) {
      var legend = group.querySelector('legend') || group.querySelector('[class*="label"], [class*="Label"]');
      if (legend && textOf(legend)) return textOf(legend);
      if (group.getAttribute('aria-label')) return clean(group.getAttribute('aria-label'));
    }
    var holder = radio.closest('[class*="field"], [class*="question"], [class*="Field"], [class*="Question"]');
    if (holder) {
      var title = holder.querySelector('label, legend, [class*="label"], [class*="Label"]');
      if (title && textOf(title) && !title.contains(radio)) return textOf(title);
    }
    return '';
  }
  function required(el, label) {
    return !!(el.required || el.getAttribute('aria-required') === 'true' || /\\*\\s*$/.test(label) || /\\(required\\)/i.test(label));
  }
  function errorOf(el) {
    if (el.getAttribute('aria-invalid') !== 'true') {
      var scope = el.closest('[class*="field"], [class*="question"], [class*="Field"], [class*="Question"]');
      var found = scope && scope.querySelector('[role="alert"], [class*="error"], [class*="Error"]');
      return found && textOf(found) ? textOf(found).slice(0, 200) : '';
    }
    var describedBy = (el.getAttribute('aria-describedby') || '').split(/\\s+/).filter(Boolean);
    for (var i = 0; i < describedBy.length; i++) {
      var node = document.getElementById(describedBy[i]);
      if (node && textOf(node)) return textOf(node).slice(0, 200);
    }
    return 'Invalid';
  }
  function controlFor(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return 'textarea';
    if (tag === 'select') return 'select';
    var role = el.getAttribute('role');
    if (role === 'combobox' || el.getAttribute('aria-autocomplete') === 'list' || el.getAttribute('aria-haspopup') === 'listbox') return 'combobox';
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'email') return 'email';
    if (type === 'tel') return 'tel';
    if (type === 'url') return 'url';
    if (type === 'date') return 'date';
    if (type === 'file') return 'file';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    return 'text';
  }

  // A page can hold search and newsletter forms too: take the one with the most fields.
  function weight(node) {
    return node.querySelectorAll('input:not([type="hidden"]):not([type="search"]), textarea, select').length +
      (node.querySelector('input[type="file"]') ? 100 : 0);
  }
  var root = document.body;
  var forms = document.querySelectorAll('form');
  var best = 1;
  for (var f = 0; f < forms.length; f++) if (weight(forms[f]) > best) { best = weight(forms[f]); root = forms[f]; }
  var fields = [];
  var seenRadio = {};
  var controls = root.querySelectorAll('input, textarea, select, [role="combobox"]');
  for (var i = 0; i < controls.length; i++) {
    var el = controls[i];
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && ['hidden', 'submit', 'button', 'image', 'reset', 'password', 'search'].indexOf(type) >= 0) continue;
    if (el.disabled || el.readOnly) continue;
    if (el.getAttribute('data-jobops-skip')) continue;
    var isFile = type === 'file';
    if (!isFile && el.getAttribute('aria-hidden') === 'true') continue;
    if (!isFile && !visible(el)) {
      // Custom checkboxes and radios hide the native input behind a styled label.
      var wrappedLabel = (type === 'checkbox' || type === 'radio') && (el.closest('label') || (el.id && document.querySelector('label[for="' + attr(el.id) + '"]')));
      if (!wrappedLabel || !visible(wrappedLabel)) continue;
    }
    var control = controlFor(el);
    if (control === 'radio') {
      var name = el.getAttribute('name') || ('radio-' + i);
      if (seenRadio[name]) continue;
      var group = Array.prototype.filter.call(root.querySelectorAll('input[type="radio"]'), function (radio) {
        return (radio.getAttribute('name') || '') === (el.getAttribute('name') || '') && !radio.disabled;
      });
      seenRadio[name] = true;
      var question = questionOf(el) || labelOf(el);
      var options = [];
      var optionHandles = {};
      for (var g = 0; g < group.length; g++) {
        var optionLabel = labelOf(group[g]) || group[g].value;
        if (!optionLabel) continue;
        options.push(optionLabel);
        optionHandles[optionLabel] = handle(group[g]);
      }
      fields.push({
        label: question, control: 'radio', name: el.getAttribute('name') || '',
        required: group.some(function (radio) { return radio.required || radio.getAttribute('aria-required') === 'true'; }) || /\\*\\s*$/.test(question),
        options: options, locator: { css: 'input[type="radio"][name="' + attr(el.getAttribute('name') || '') + '"]' },
        error: errorOf(el), filled: group.some(function (radio) { return radio.checked; }),
        handle: handle(el), optionHandles: optionHandles
      });
      continue;
    }
    var label = labelOf(el);
    if (control === 'file' && /^(attach|upload|browse|choose file|select file|choose|select)$/i.test(label)) {
      var fileGroup = el.closest('[role="group"][aria-labelledby]');
      var groupLabel = fileGroup ? labelOf(fileGroup) : '';
      var named = fileGroup ? document.getElementById(fileGroup.getAttribute('aria-labelledby')) : null;
      label = textOf(named) || groupLabel || label;
    }
    var field = {
      label: label, control: control, name: el.getAttribute('name') || el.id || '',
      required: required(el, label), locator: { css: stable(el) }, error: errorOf(el),
      filled: control === 'file' ? !!(el.files && el.files.length) : control === 'checkbox' ? !!el.checked : !!el.value,
      handle: handle(el)
    };
    if (control === 'select') {
      var opts = [];
      for (var o = 0; o < el.options.length; o++) {
        var option = el.options[o];
        if (option.value === '' || option.disabled) continue;
        opts.push(clean(option.textContent));
      }
      field.options = opts;
    }
    fields.push(field);
  }

  var advance = [];
  var buttons = root.querySelectorAll('button, input[type="submit"], [role="button"]');
  for (var b = 0; b < buttons.length; b++) {
    var button = buttons[b];
    if (!visible(button) || button.disabled || button.getAttribute('aria-disabled') === 'true') continue;
    var text = clean(button.tagName === 'INPUT' ? button.value : (button.innerText || button.textContent)) || clean(button.getAttribute('aria-label'));
    if (!text || text.length > 60) continue;
    var kind = null;
    if (/^(submit( my)?( application)?|apply( now| for this job)?|send( my)? application|complete application)$/i.test(text)) kind = 'submit';
    else if (/^(next|continue|save (&|and) continue|next step|review)$/i.test(text)) kind = 'next';
    if (!kind) continue;
    advance.push({ label: text, kind: kind, locator: { role: 'button', name: text }, handle: handle(button) });
  }

  // Invisible CAPTCHAs keep a full-size frame in the page that is hidden until it is needed.
  function shown(node) {
    for (var el = node; el && el !== document.documentElement; el = el.parentElement) {
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    }
    return true;
  }
  var blockers = [];
  var captcha = document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, .h-captcha, [data-sitekey]');
  for (var c = 0; c < captcha.length; c++) {
    var widget = captcha[c];
    // Invisible reCAPTCHA shows a badge, which is not a challenge for the person to solve.
    if (widget.getAttribute('data-size') === 'invisible' || widget.closest('.grecaptcha-badge')) continue;
    var box = widget.getBoundingClientRect();
    if (box.width < 150 || box.height < 40 || !shown(widget)) continue;
    blockers.push('captcha');
    break;
  }
  var passwords = document.querySelectorAll('input[type="password"]');
  for (var p = 0; p < passwords.length; p++) if (visible(passwords[p])) { blockers.push('login'); break; }
  var otp = document.querySelector('input[autocomplete="one-time-code"]');
  if (otp && visible(otp)) blockers.push('mfa');

  var headingEl = root.querySelector('h1, h2') || document.querySelector('h1, h2');
  return {
    url: location.href,
    heading: clean(headingEl ? headingEl.textContent : document.title).slice(0, 200),
    fields: fields, advance: advance, blockers: blockers
  };
})`;

interface RawField {
  label: string;
  control: FieldControl;
  name?: string;
  required: boolean;
  options?: string[];
  locator: SnapshotField["locator"];
  error?: string;
  filled?: boolean;
  handle?: string;
  optionHandles?: Record<string, string>;
}

interface RawSnapshot {
  url: string;
  heading: string;
  fields: RawField[];
  advance: FormSnapshot["advance"];
  blockers: FormSnapshot["blockers"];
}

/** Labels read for people: drop the required marker the page appends. */
function cleanLabel(label: string): string {
  return label.replace(/\s*(?:[*✱]|\(required\))+\s*$/i, "").trim();
}

/** Derive keys from the raw controls. Two identical controls get distinct keys, in page order. */
export function buildSnapshot(raw: RawSnapshot): FormSnapshot {
  const seen = new Map<string, number>();
  const fields = raw.fields
    .map((field) => ({ ...field, label: cleanLabel(field.label) }))
    .filter((field) => field.label)
    .map((field): SnapshotField => {
      let key = fieldKey(field.label, field.control, field.name);
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      if (count > 1) key = fieldKey(`${field.label} #${count}`, field.control, field.name);
      return {
        key,
        label: field.label.slice(0, 300),
        control: field.control,
        ...(field.name ? { name: field.name } : {}),
        required: field.required,
        ...(field.options?.length ? { options: field.options.slice(0, 100) } : {}),
        locator: field.locator,
        ...(field.error ? { error: field.error } : {}),
        ...(field.filled ? { filled: true } : {}),
        ...(field.handle ? { handle: field.handle } : {}),
        ...(field.optionHandles ? { optionHandles: field.optionHandles } : {}),
      };
    });
  return {
    url: raw.url,
    heading: raw.heading,
    fields,
    advance: raw.advance,
    blockers: raw.blockers,
  };
}
