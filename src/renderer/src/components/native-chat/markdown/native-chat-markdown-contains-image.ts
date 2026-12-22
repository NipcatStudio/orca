import { Children, isValidElement, type ReactNode } from 'react'

export type MarkdownElementProps = { node?: { tagName: string }; children?: ReactNode }

export function containsImage(children: ReactNode): boolean {
  return Children.toArray(children).some(
    (child) =>
      isValidElement<MarkdownElementProps>(child) &&
      (child.props.node?.tagName === 'img' || containsImage(child.props.children))
  )
}
