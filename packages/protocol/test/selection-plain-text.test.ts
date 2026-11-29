import { describe, expect, it } from 'vitest';
import {
  extractSelectionContext,
  formatSnapshotForLlm,
  labelToPlainText,
  parseMxGraphXml,
} from '../src/index.js';

const HTML_LABEL_XML = `<mxfile host="test" compressed="false">
  <diagram id="p1" name="Main">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="n-app" value="&lt;b&gt;Phone App&lt;/b&gt;&lt;br/&gt;&lt;font style=&quot;font-size: 10px&quot;&gt;iOS &amp;amp; Android&lt;/font&gt;" style="rounded=1;html=1;" vertex="1" parent="1">
          <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
        <mxCell id="n-api" value="API&#10;Gateway" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="400" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
        <mxCell id="e-1" value="&lt;i&gt;calls&lt;/i&gt;&amp;nbsp;HTTPS" style="html=1;" edge="1" parent="1" source="n-app" target="n-api">
          <mxGeometry relative="1" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

describe('labelToPlainText', () => {
  it('turns Draw.io HTML labels into compact plain text', () => {
    expect(labelToPlainText('<b>Phone App</b><br/><font style="x">iOS</font>')).toBe('Phone App / iOS');
    expect(labelToPlainText('a<BR>b<br />c')).toBe('a / b / c');
    expect(labelToPlainText('<div>one</div><div>two</div>')).toBe('one / two');
    expect(labelToPlainText('x &lt; y &gt; z &amp; &quot;q&quot;&nbsp;&#65;&#x42;')).toBe('x < y > z & "q" AB');
    expect(labelToPlainText('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
    expect(labelToPlainText('Note title\nbody   text')).toBe('Note title / body text');
    expect(labelToPlainText('   ')).toBe('');
    expect(labelToPlainText(undefined)).toBe('');
  });
});

describe('LLM markdown uses plain-text labels', () => {
  it('strips HTML in node/edge lines while the IR keeps the raw label', () => {
    const snap = parseMxGraphXml(HTML_LABEL_XML);
    const md = formatSnapshotForLlm(snap);
    expect(md).toContain('[n-app] (');
    expect(md).toContain('"Phone App / iOS & Android"');
    expect(md).toContain('"API / Gateway"');
    expect(md).toContain('n-app -> n-api "calls HTTPS"');
    expect(md).not.toMatch(/<b>|<br|<font|<i>/i);

    const rawNode = snap.pages[0]!.nodes.find((n) => n.id === 'n-app')!;
    expect(rawNode.label).toContain('<b>Phone App</b>');

    const ctx = extractSelectionContext(snap, ['n-app']);
    expect(ctx.summary).toContain('"Phone App / iOS & Android"');
    expect(ctx.summary).not.toMatch(/<b>|<br|<font/i);
  });
});
