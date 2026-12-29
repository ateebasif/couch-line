// Asks for the microphone once, for the side panel (which can't ask itself).
navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => {
  s.getTracks().forEach((t) => t.stop());
  window.close();
}, () => { document.getElementById('text').textContent = 'The microphone is blocked. Allow it for Couchline in Chrome\'s site settings, then try again.'; });
