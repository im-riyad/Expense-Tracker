'use strict';

/*
 * Adds accessible show/hide controls to cloud-password inputs,
 * including fields rendered later by Settings.
 * PIN fields are intentionally excluded.
 */

export function setupPasswordVisibility() {
  const selector = 'input[type="password"]';

  function enhance(input) {
    if (!(input instanceof HTMLInputElement)) return;
    if (input.dataset.passwordVisibilityReady === 'true') return;
    // Numeric PIN fields are excluded. Do not inspect the element ID: the
    // Forgot PIN password field also contains the word "pin" in its ID.
    if (input.inputMode === 'numeric') return;

    const wrapper = document.createElement('div');
    wrapper.className = 'password-field';

    input.parentNode.insertBefore(wrapper, input);
    wrapper.appendChild(input);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'password-visibility-toggle';
    toggle.textContent = 'Show';
    toggle.setAttribute('aria-label', 'Show password');
    toggle.setAttribute('aria-pressed', 'false');
    toggle.addEventListener('click', () => {
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      toggle.textContent = reveal ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
      toggle.setAttribute('aria-pressed', String(reveal));
    });

    wrapper.appendChild(toggle);
    input.dataset.passwordVisibilityReady = 'true';
  }

  document.querySelectorAll(selector).forEach(enhance);

  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches?.(selector)) enhance(node);
        node.querySelectorAll?.(selector).forEach(enhance);
      }
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });
}
