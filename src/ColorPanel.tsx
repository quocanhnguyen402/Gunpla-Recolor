import { useEffect, useState } from 'react';
import { HexColorPicker } from 'react-colorful';

interface Props {
  color: string;
  onChange: (hex: string) => void;
}

function HexField({ color, onChange }: Props) {
  const [draft, setDraft] = useState(color);
  useEffect(() => setDraft(color), [color]);

  const edit = (text: string) => {
    const digits = text.replace(/[^0-9a-f]/gi, '').slice(0, 6).toLowerCase();
    setDraft('#' + digits);
    if (digits.length === 6) onChange('#' + digits);
  };

  // Short codes like #f00 are expanded only when done typing, since they may be the start of a longer one.
  const finish = () => {
    const digits = draft.slice(1);
    if (digits.length === 3) onChange('#' + [...digits].map((d) => d + d).join(''));
    else setDraft(color);
  };

  return (
    <label className="hex">
      Hex
      <input
        type="text"
        spellCheck={false}
        autoComplete="off"
        value={draft}
        onChange={(e) => edit(e.target.value)}
        onBlur={finish}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finish();
        }}
      />
    </label>
  );
}

export function ColorPanel({ color, onChange }: Props) {
  return (
    <div className="color-panel">
      <HexColorPicker color={color} onChange={onChange} />
      <HexField color={color} onChange={onChange} />
    </div>
  );
}
