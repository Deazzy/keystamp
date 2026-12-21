// Keystamp quickstart (Go 1.21+). Run:  go run ./quickstart
// First run asks for the license key (or reads KEYSTAMP_LICENSE_KEY). It is never taken from the
// command line, where other users of the computer could see it in the process list.
// `npm run snippet -- --lang go` prints this file with your server and public key filled in.
package main

import (
	"bufio"
	"fmt"
	"os"
	"os/signal"
	"strings"

	keystamp "github.com/keystamp/keystamp-go"
)

func main() {
	ks, err := keystamp.NewKeystamp(keystamp.Options{
		Server:    "https://licenses.example.com",
		Product:   "myapp",
		PublicKey: "PASTE-YOUR-PUBLIC-KEY",
		AppName:   "My App", // names the folder the license is remembered in
		OnRevoked: func(e *keystamp.LicenseError) { // banned, expired, or offline too long
			fmt.Println(e.UserMessage())
			os.Exit(2)
		},
	})
	if err != nil {
		panic(err) // the public key was pasted wrong
	}

	var lic *keystamp.License
	typed := os.Getenv("KEYSTAMP_LICENSE_KEY")
	if typed == "" && ks.SavedKey() == "" {
		fmt.Print("License key: ")
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		typed = strings.TrimSpace(line)
	}
	if typed != "" {
		lic, err = ks.Activate(typed) // a key was entered: check it and remember it
	} else {
		lic, err = ks.Check() // later starts: the saved key, works offline too
	}
	if err != nil {
		if le, ok := err.(*keystamp.LicenseError); ok {
			fmt.Println(le.UserMessage()) // e.g. "That license key wasn't recognised. Check it for typos."
		} else {
			fmt.Println(err)
		}
		os.Exit(1)
	}
	defer ks.Close() // frees a floating seat

	mode := ""
	if lic.Offline {
		mode = ", offline mode"
	}
	fmt.Printf("Licensed: %s (%s)%s\n", lic.Plan, lic.Kind, mode)
	if lic.HasFeature("export") {
		fmt.Println("Export is unlocked.")
	}

	if os.Getenv("KEYSTAMP_QUICKSTART_ONCE") == "" {
		stop := make(chan os.Signal, 1) // your app runs here
		signal.Notify(stop, os.Interrupt)
		<-stop
	}
}
