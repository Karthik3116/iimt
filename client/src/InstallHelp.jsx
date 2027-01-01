import { useEffect, useRef, useState } from 'react';
import { Download, Share } from 'lucide-react';
import './install.css';

export default function InstallHelp({ mode, onClose }) {
  const dialog = useRef(null);
  const [copyStatus, setCopyStatus] = useState('');
  const embedded = mode.endsWith('-browser');
  const browser = mode === 'ios-browser' ? 'Safari' : 'Chrome';

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  async function copyLink() {
    const url = window.location.origin + '/';
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus('Portal link copied.');
    } catch {
      setCopyStatus(url);
    }
  }

  return (
    <dialog ref={dialog} className="install-help" aria-labelledby="install-title"
      onCancel={onClose} onClick={event => { if (event.target === dialog.current) onClose(); }}>
      <div>
        <h3 id="install-title"><Download size={20} />
          {mode === 'open' ? 'Open IIMT Portal' : 'Install IIMT Portal'}
        </h3>
        {embedded ? (
          <p>Use this app’s menu to open the portal in <strong>{browser}</strong>,
            or copy the link and paste it there. Then tap <strong>Install App</strong>.</p>
        ) : mode === 'ios' ? (
          <ol>
            <li>Open your browser’s <strong>Share</strong> <Share size={16} /> menu.</li>
            <li>Choose <strong>Add to Home Screen</strong>. If it’s missing, check Edit Actions or open the portal in Safari.</li>
            <li>Keep <strong>Open as Web App</strong> on if shown, then tap <strong>Add</strong>.</li>
          </ol>
        ) : mode === 'android' ? (
          <p>In Chrome, open the <strong>⋮</strong> menu and choose <strong>Add to Home screen</strong> or
            <strong> Install and create shortcut</strong>. Select <strong>Install</strong> if available.</p>
        ) : mode === 'open' ? (
          <p>Open <strong>IIMT Portal</strong> from your device’s app launcher.</p>
        ) : (
          <p>Use your browser’s install option in the address bar or menu, if available.</p>
        )}
        {(mode === 'ios' || mode === 'android') && (
          <p>Already installed? Tap <strong>IIMT Portal</strong> on your Home Screen.</p>
        )}
        {copyStatus && <p role="status">{copyStatus}</p>}
        <footer>
          {embedded && <button type="button" onClick={copyLink}>Copy link</button>}
          <button type="button" onClick={onClose}>Got it</button>
        </footer>
      </div>
    </dialog>
  );
}
