package main

import "github.com/spf13/cobra"

func main() {
	root := &cobra.Command{Use: "cli", Run: func(c *cobra.Command, a []string) { c.Println("hi") }}
	root.Execute()
}
