import type { PhrasingContent, Root } from 'mdast';
import { findAndReplace } from 'mdast-util-find-and-replace';
import type { Plugin } from 'unified';

// `==highlighted==` renders as <mark>; not part of CommonMark or GFM.
// Only single-line spans without `=` inside are matched; nested inline markup
// inside `==…==` is not re-parsed. Unmatched `==` stays literal text.
const PATTERN = /(?<!=)==(?!=)([^=\n]+?)==(?!=)/g;

export const remarkMark: Plugin<[], Root> = () => {
  return (tree) => {
    findAndReplace(tree, [PATTERN, (_match, inner: string) => ({
      type: 'mark',
      data: { hName: 'mark' },
      children: [{ type: 'text', value: inner }],
    }) as unknown as PhrasingContent]);
  };
};
